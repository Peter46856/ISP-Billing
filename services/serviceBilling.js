'use strict';
const {query,withTransaction}=require('../db');
const {reachedStages}=require('./restrictions');
const {issueInvoice}=require('./invoicing');
const {queueDunningNotice}=require('./subscriberNotifications');
const {allocateServiceFunds}=require('./c2bPayments');
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const problem=(message,status=400)=>Object.assign(new Error(message),{status});
async function savePolicy(id,body,actor){
    const depletion=body?.depletion_action===undefined?'RESTRICT':body.depletion_action;
    if(!uuid.test(id)||typeof body?.enabled!=='boolean'||!Number.isInteger(body.cycle_days)||body.cycle_days<1||body.cycle_days>366||!Number.isInteger(body.tax_bps)||body.tax_bps<0||body.tax_bps>10000||typeof body.restricted_profile!=='string'||!body.restricted_profile.trim()||body.restricted_profile.length>100||!/^\d+[kKmMgG]?\/\d+[kKmMgG]?$/.test(body.restricted_rate||'')||!['RESTRICT','DISCONNECT'].includes(depletion)||body.network_reviewed!==true||typeof body.reason!=='string'||body.reason.trim().length<10||body.reason.length>1000)throw problem('Provide cycle days, approved tax, restricted profile/rate, depletion action, reviewed network confirmation and reason.');
    return withTransaction(async client=>{
        const s=(await client.query(`SELECT s.id,s.status,s.access_type,s.archived_at,c.service_id FROM subscriber_services s LEFT JOIN service_network_configs c ON c.service_id=s.id WHERE s.id=$1 FOR UPDATE OF s`,[id])).rows[0];
        if(!s)throw problem('Service not found.',404);if(s.archived_at)throw problem('Restore the service before changing its billing policy.',409);if(s.access_type!=='PPPOE'||!s.service_id)throw problem('Configure this PPPoE service network first.',409);
        const pending=await client.query(`SELECT id FROM service_network_jobs WHERE service_id=$1 AND status='PENDING'`,[id]);if(pending.rowCount)throw problem('Wait for the pending network job before changing billing policy.',409);
        // Disabling automation while restricted or disconnected would strand credentials in the depleted profile.
        const old=(await client.query('SELECT applied_mode FROM service_billing_policies WHERE service_id=$1',[id])).rows[0];
        if(!body.enabled&&old&&['RESTRICTED','DISCONNECTED'].includes(old.applied_mode))throw problem('Restore paid access or manually suspend before disabling automation.',409);
        await client.query(`INSERT INTO service_billing_policies(service_id,enabled,cycle_days,tax_bps,restricted_profile,restricted_rate,depletion_action,manual_hold) VALUES($1,$2,$3,$4,$5,$6,$7,$8)
            ON CONFLICT(service_id) DO UPDATE SET enabled=EXCLUDED.enabled,cycle_days=EXCLUDED.cycle_days,tax_bps=EXCLUDED.tax_bps,restricted_profile=EXCLUDED.restricted_profile,restricted_rate=EXCLUDED.restricted_rate,depletion_action=EXCLUDED.depletion_action,applied_mode='UNKNOWN',updated_at=NOW()`,[id,body.enabled,body.cycle_days,body.tax_bps,body.restricted_profile.trim(),body.restricted_rate,depletion,['DRAFT','SUSPENDED'].includes(s.status)]);
        await client.query(`INSERT INTO admin_audit_log(admin_username,action,resource_type,resource_id,details_json) VALUES($1,'SET_SERVICE_BILLING_POLICY','subscriber_services',$2,$3)`,[actor,id,JSON.stringify({...body,depletion_action:depletion})]);
        return {saved:true};
    });
}
async function deletePolicy(id,body,actor){
    if(!uuid.test(id)||typeof body?.reason!=='string'||body.reason.trim().length<10||body.reason.length>1000)throw problem('Give a reason of at least 10 characters to reset the billing policy.');
    return withTransaction(async client=>{
        const row=(await client.query(`SELECT b.enabled,b.applied_mode,b.manual_hold,b.admin_disabled,s.archived_at
            FROM service_billing_policies b JOIN subscriber_services s ON s.id=b.service_id
            WHERE b.service_id=$1 FOR UPDATE OF b`,[id])).rows[0];
        if(!row)throw problem('This service has no billing policy.',404);
        if(row.archived_at)throw problem('Restore the service before resetting its billing policy.',409);
        if(row.enabled)throw problem('Disable automatic billing before resetting the policy.',409);
        if(['RESTRICTED','DISCONNECTED'].includes(row.applied_mode))throw problem('Restore paid access or manually suspend before resetting the policy.',409);
        if(row.manual_hold||row.admin_disabled)throw problem('Clear every manual and administrative hold before resetting the policy.',409);
        const pending=await client.query("SELECT 1 FROM service_network_jobs WHERE service_id=$1 AND status='PENDING' LIMIT 1",[id]);
        if(pending.rowCount)throw problem('Wait for the pending router job before resetting the policy.',409);
        await client.query('DELETE FROM service_billing_policies WHERE service_id=$1',[id]);
        await client.query(`INSERT INTO admin_audit_log(admin_username,action,resource_type,resource_id,details_json) VALUES($1,'RESET_SERVICE_BILLING_POLICY','subscriber_services',$2,$3)`,[actor,id,JSON.stringify({reason:body.reason.trim()})]);
        return {reset:true};
    });
}
async function issueCurrentInvoice(id){
    const result=await query(`SELECT s.id,s.plan_id,s.status,p.plan_name,(p.price_kes*100)::bigint::text AS subtotal_minor,b.cycle_days,b.tax_bps,
        (CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Nairobi')::date::text AS today,
        ((CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Nairobi')::date+b.cycle_days)::text AS ends
        FROM subscriber_services s JOIN service_billing_policies b ON b.service_id=s.id JOIN pricing_plans p ON p.id=s.plan_id
        WHERE s.id=$1 AND s.archived_at IS NULL AND b.enabled=TRUE AND p.is_active=TRUE AND NOT EXISTS(SELECT 1 FROM billing_invoices i WHERE i.service_id=s.id AND i.period_end>(CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Nairobi')::date)`,[id]);
    if(!result.rowCount)return;
    const r=result.rows[0];if(BigInt(r.subtotal_minor)<=0n)return;
    try{await issueInvoice({service_id:id,request_key:'cycle:'+id+':'+r.today,description:r.plan_name+' subscription',period_start:r.today,period_end:r.ends,due_date:r.today,subtotal_minor:r.subtotal_minor,tax_bps:r.tax_bps},'service-billing-worker',null);}
    catch(err){if(err.status!==409&&err.code!=='23505')throw err;/* A competing cycle issuer won; immutable invoice is authoritative. */}
}
async function reconcileAccess(id){
    return withTransaction(async client=>{
        const row=(await client.query(`SELECT s.id,s.status,b.enabled,b.manual_hold,b.admin_disabled,b.depletion_action,b.applied_mode,
            EXISTS(SELECT 1 FROM billing_invoice_balances i WHERE i.service_id=s.id AND i.outstanding_minor=0
                AND i.period_start<=(NOW() AT TIME ZONE 'Africa/Nairobi')::date AND i.period_end>(NOW() AT TIME ZONE 'Africa/Nairobi')::date) AS paid
            FROM subscriber_services s JOIN service_billing_policies b ON b.service_id=s.id WHERE s.id=$1 AND s.archived_at IS NULL FOR UPDATE OF s`,[id])).rows[0];
        if(!row||!row.enabled)return;
        const mode=row.manual_hold||row.admin_disabled?'HOLD':row.paid?'PAID':row.depletion_action==='DISCONNECT'?'DISCONNECTED':'RESTRICTED';
        if(row.applied_mode===mode)return;
        if((await client.query(`SELECT id FROM service_network_jobs WHERE service_id=$1 AND status='PENDING'`,[id])).rowCount)return;
        const operation=mode==='PAID'?'ENABLE':mode==='RESTRICTED'?'RESTRICT':'DISABLE';
        // A terminal failure needs operator review rather than an endless fresh-job retry loop.
        if(row.status==='ERROR')return;
        const job=(await client.query('INSERT INTO service_network_jobs(service_id,operation,target_mode) VALUES($1,$2,$3) RETURNING id',[id,operation,mode])).rows[0];
        await client.query('UPDATE subscriber_services SET status=$1 WHERE id=$2',[['HOLD','DISCONNECTED'].includes(mode)?'SUSPEND_PENDING':'PROVISIONING',id]);
        await client.query(`INSERT INTO admin_audit_log(admin_username,action,resource_type,resource_id,details_json) VALUES('service-billing-worker','QUEUE_BILLING_ACCESS','subscriber_services',$1,$2)`,[id,JSON.stringify({job_id:job.id,operation,mode})]);
    });
}
async function setServiceRestriction(id,body,actor){
    if(!uuid.test(id)||!['MANUAL','ADMIN'].includes(body?.code)||typeof body.enabled!=='boolean'||typeof body.reason!=='string'||body.reason.trim().length<10||body.reason.length>1000)throw problem('Choose a manual or administrative hold, whether it is active, and a reason.');
    const saved=await withTransaction(async client=>{
        const policy=(await client.query(`SELECT b.manual_hold,b.admin_disabled,s.archived_at
            FROM service_billing_policies b JOIN subscriber_services s ON s.id=b.service_id
            WHERE b.service_id=$1 FOR UPDATE OF b`,[id])).rows[0];
        if(!policy)throw problem('Save a billing policy before setting a separate hold.',409);
        if(policy.archived_at)throw problem('Restore the service before changing its holds.',409);
        const next={manual_hold:body.code==='MANUAL'?body.enabled:policy.manual_hold,admin_disabled:body.code==='ADMIN'?body.enabled:policy.admin_disabled};
        await client.query('UPDATE service_billing_policies SET manual_hold=$1,admin_disabled=$2,applied_mode=$3,updated_at=NOW() WHERE service_id=$4', [next.manual_hold,next.admin_disabled,'UNKNOWN',id]);
        await client.query(`INSERT INTO admin_audit_log(admin_username,action,resource_type,resource_id,details_json) VALUES($1,'SET_SERVICE_RESTRICTION','subscriber_services',$2,$3)`,[actor,id,JSON.stringify({...next,reason:body.reason.trim()})]);
        return next;
    });
    await reconcileAccess(id);
    return saved;
}
async function recordSubscriberDunning(){
    const asOf=new Date().toLocaleDateString('en-CA',{timeZone:'Africa/Nairobi'});
    const invoices=(await query(`SELECT i.id,i.service_id,i.due_date::text AS due_on FROM billing_invoice_balances i
        JOIN subscriber_services s ON s.id=i.service_id
        WHERE i.outstanding_minor>0 AND s.archived_at IS NULL`)).rows||[];
    for(const invoice of invoices){
        // The notice row is the deduplication lock. Only the pass that actually
        // inserts a stage queues its SMS, so a reminder is never sent twice.
        await withTransaction(async client=>{
            for(const stage of reachedStages(invoice.due_on,asOf)){
                const inserted=await client.query(`INSERT INTO billing_dunning_notices(invoice_id,service_id,stage) VALUES($1,$2,$3) ON CONFLICT(invoice_id,stage) DO NOTHING RETURNING id,invoice_id,service_id,stage`,[invoice.id,invoice.service_id,stage]);
                if(inserted&&inserted.rowCount)await queueDunningNotice(client,inserted.rows[0]);
            }
        });
    }
}
async function runServiceBillingPass(){
    const tenants=require('../utils/tenantContext');if(tenants.enabled()&&!tenants.currentTenant())return require('./tenantWorkers').forEachTenant(runServiceBillingPass);
    await recordSubscriberDunning();
    const services=await query(`SELECT b.service_id FROM service_billing_policies b
        JOIN subscriber_services s ON s.id=b.service_id
        WHERE b.enabled=TRUE AND s.archived_at IS NULL ORDER BY b.updated_at,b.service_id LIMIT 100`);
    for(const {service_id:id} of services.rows){
        try{await issueCurrentInvoice(id);await allocateServiceFunds(id);await reconcileAccess(id);}
        catch(_err){require('../utils/logger').error({service_id:id},'Service billing requires review; next service continues.');}
        finally{await query('UPDATE service_billing_policies SET updated_at=NOW() WHERE service_id=$1',[id]);}
    }
}
module.exports={savePolicy,deletePolicy,issueCurrentInvoice,reconcileAccess,setServiceRestriction,recordSubscriberDunning,runServiceBillingPass};
