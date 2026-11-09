'use strict';
const assert=require('assert/strict');
const request=require('supertest');
const {receiveConfirmation,matchPayment,allocateServiceFunds}=require('../../services/c2bPayments');
const {savePolicy,reconcileAccess,issueCurrentInvoice}=require('../../services/serviceBilling');
const {finalizeTransaction}=require('../../services/transactionProcessor');
module.exports=async function renewalChecks({db,run,ta,tb,da,app,pass}){
    app.use('/api/subscriber',require('../../routes/subscriberPortalRoutes'));
    const account=(await run(ta,()=>db.query('SELECT billing_account FROM subscriber_services WHERE id=$1',[da.service.id]))).rows[0].billing_account;
    assert.match(account,/^P(?:[0-9]{10}|[A-F0-9]{16})$/);
    await assert.rejects(run(ta,()=>db.query('UPDATE subscriber_services SET billing_account=$1 WHERE id=$2',['P0000000000000000',da.service.id])),/permanent/);
    const body={TransID:'LABC2B000001',BusinessShortCode:'123456',BillRefNumber:account,TransAmount:'25.00',TransactionType:'Pay Bill'};
    const sourceEnv=process.env.MPESA_C2B_TRUSTED_IPS;
    try{
        delete process.env.MPESA_C2B_TRUSTED_IPS;
        assert.equal((await request(app).post('/webhooks/'+ta.slug+'/mpesa/c2b/confirmation').send({...body,TransID:'LABHTTP00001'})).status,503);
        process.env.MPESA_C2B_TRUSTED_IPS='127.0.0.1,::1';
        const callback=await request(app).post('/webhooks/'+ta.slug+'/mpesa/c2b/confirmation').send({...body,TransID:'LABHTTP00001',BillRefNumber:'UNKNOWN-HTTP-ACCOUNT'});
        assert.equal(callback.status,200);assert.equal(callback.body.ResultCode,0);
        assert.equal((await run(ta,()=>db.query("SELECT status FROM mpesa_c2b_payments WHERE receipt_number='LABHTTP00001'"))).rows[0].status,'REVIEW');
    }finally{if(sourceEnv===undefined)delete process.env.MPESA_C2B_TRUSTED_IPS;else process.env.MPESA_C2B_TRUSTED_IPS=sourceEnv;}
    const received=await Promise.all([run(ta,()=>receiveConfirmation(body)),run(ta,()=>receiveConfirmation(body))]);
    assert.equal(received.filter(r=>r.replayed).length,1);
    await run(ta,()=>allocateServiceFunds(da.service.id));
    assert.equal((await run(ta,()=>db.query('SELECT outstanding_minor FROM billing_invoice_balances WHERE id=$1',[da.invoice.id]))).rows[0].outstanding_minor,'2500');
    await assert.rejects(run(ta,()=>receiveConfirmation({...body,TransAmount:'500.00'})),err=>err.status===409);
    await assert.rejects(run(ta,()=>receiveConfirmation({...body,TransID:'LABFOREIGN01',BusinessShortCode:'999999'})),err=>err.status===403);
    assert.equal((await run(tb,()=>db.query('SELECT id FROM mpesa_c2b_payments WHERE receipt_number=$1',[body.TransID]))).rowCount,0);
    pass('permanent PPPoE accounts, concurrent C2B deduplication, exact partial allocation and tenant/shortcode isolation');
    const unknown=await run(ta,()=>receiveConfirmation({...body,TransID:'LABUNMATCH01',BillRefNumber:'WRONG-ACCOUNT'}));
    assert.equal(unknown.payment.status,'REVIEW');assert.equal(unknown.payment.receipt_id,null);
    await run(ta,()=>matchPayment(unknown.payment.id,{billing_account:account,reason:'Confirmed intended subscriber account'},'lab'));
    await Promise.all([run(ta,()=>allocateServiceFunds(da.service.id)),run(ta,()=>allocateServiceFunds(da.service.id))]);
    assert.equal((await run(ta,()=>db.query('SELECT outstanding_minor FROM billing_invoice_balances WHERE id=$1',[da.invoice.id]))).rows[0].outstanding_minor,'0');
    await assert.rejects(run(ta,()=>matchPayment(unknown.payment.id,{billing_account:account,reason:'Cannot spend the same receipt again'},'lab')),err=>err.status===409);
    pass('unknown PayBill accounts wait for audited matching; concurrent allocations cannot overpay or reassign receipts');
    await run(ta,async()=>{
        await db.query(`CREATE FUNCTION lab_reject_c2b_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='MATCH_C2B_PAYMENT' THEN RAISE EXCEPTION 'intentional C2B audit failure'; END IF; RETURN NEW; END $$`);
        await db.query('CREATE TRIGGER lab_reject_c2b_audit BEFORE INSERT ON admin_audit_log FOR EACH ROW EXECUTE FUNCTION lab_reject_c2b_audit()');
        await assert.rejects(receiveConfirmation({...body,TransID:'LABROLLBACK1'}),/intentional C2B audit failure/);
        assert.equal((await db.query("SELECT receipt_number FROM mpesa_receipt_claims WHERE receipt_number='LABROLLBACK1'")).rowCount,0);
        assert.equal((await db.query("SELECT id FROM mpesa_c2b_payments WHERE receipt_number='LABROLLBACK1'")).rowCount,0);
        await db.query('DROP TRIGGER lab_reject_c2b_audit ON admin_audit_log');await db.query('DROP FUNCTION lab_reject_c2b_audit()');
        const result=await receiveConfirmation({...body,TransID:'LABROLLBACK1'});assert.equal(result.payment.status,'MATCHED');
    });
    pass('C2B audit failure rolls back payment, receipt and shared receipt claim and permits a safe retry');
    await run(ta,async()=>{
        const tx=(await db.query(`INSERT INTO transactions(provider,reference_id,phone,amount,plan_id,service_id) VALUES('MPESA_DARAJA','LAB-PPPOE-STK','254712345678',100,$1,$2) RETURNING id`,[da.plan.id,da.service.id])).rows[0];
        await finalizeTransaction({referenceId:'LAB-PPPOE-STK',newReferenceId:'LABPPPOESTK1',provider:'MPESA_DARAJA',isSuccess:true,amount:100,phone:'254712345678',rawPayload:{}});
        await finalizeTransaction({referenceId:'LAB-PPPOE-STK',newReferenceId:'LABPPPOESTK1',provider:'MPESA_DARAJA',isSuccess:true,amount:100,phone:'254712345678',rawPayload:{}});
        assert.equal((await db.query('SELECT id FROM hotspot_users WHERE transaction_id=$1',[tx.id])).rowCount,0);
        assert.equal((await db.query('SELECT id FROM billing_receipts WHERE transaction_id=$1',[tx.id])).rowCount,1);
        const duplicate=await receiveConfirmation({...body,TransID:'LABPPPOESTK1',TransAmount:'100.00'});assert.equal(duplicate.payment.status,'REVIEW');assert.equal(duplicate.payment.receipt_id,null);
        await assert.rejects(matchPayment(duplicate.payment.id,{billing_account:account,reason:'Attempt to double spend STK receipt'},'lab'),err=>err.status===409);
    });
    pass('PPPoE STK settles one service receipt without a Hotspot voucher; shared M-Pesa receipt cannot fund both STK and PayBill');
    await run(ta,()=>savePolicy(da.service.id,{enabled:true,cycle_days:30,tax_bps:0,restricted_profile:'renewal-only',restricted_rate:'128k/128k',network_reviewed:true,reason:'Enable disposable subscription fixture'},'lab'));
    await run(ta,()=>reconcileAccess(da.service.id));
    assert.equal((await run(ta,()=>db.query("SELECT operation FROM service_network_jobs WHERE service_id=$1 AND status='PENDING'",[da.service.id]))).rows[0].operation,'ENABLE');
    const login=await request(app).post('/api/subscriber/login').set('X-ISP-Slug',ta.slug).send({billing_account:account,password:ta.slug+'-password'});
    assert.equal(login.status,200);const bearer='Bearer '+login.body.token;
    const detail=await request(app).get('/api/subscriber/account').set('X-ISP-Slug',ta.slug).set('Authorization',bearer);
    assert.equal(detail.status,200);assert.equal(detail.body.service.billing_account,account);assert.equal(JSON.stringify(detail.body).includes('encrypted_password'),false);
    assert.equal((await request(app).get('/api/subscriber/account').set('X-ISP-Slug',tb.slug).set('Authorization',bearer)).status,401);
    assert.equal((await request(app).get('/api/admin/subscribers').set('Authorization',bearer)).status,401);
    await run(ta,()=>db.query('UPDATE service_billing_policies SET manual_hold=TRUE WHERE service_id=$1',[da.service.id]));
    const denied=await request(app).post('/internal/radius/'+ta.slug+'/authorize').auth('billing','tenant-a-radius-token-abcdefghijklmnopqrstuvwxyz').send({username:'same-radius-user',nas_ip:'127.0.0.1',policy_version:'2'});
    assert.equal(denied.status,403);
    pass('paid invoices queue restoration; subscriber tokens cannot cross ISP/admin scopes and payment cannot bypass a manual hold');
    const expiredFixture=await run(ta,async()=>{
        const sub=(await db.query("INSERT INTO subscribers(external_reference,display_name,phone) VALUES('renewal-expiry','Expiry Lab','254712345678') RETURNING id")).rows[0];
        const svc=(await db.query("INSERT INTO subscriber_services(subscriber_id,service_reference,access_type,plan_id,status) VALUES($1,'renewal-expiry','PPPOE',$2,'ACTIVE') RETURNING id",[sub.id,da.plan.id])).rows[0];
        const source=(await db.query('SELECT * FROM service_network_configs WHERE service_id=$1',[da.service.id])).rows[0];
        await db.query('INSERT INTO service_network_configs(service_id,nas_id,username,encrypted_password,profile_name,expected_rate,auth_mode) VALUES($1,$2,$3,$4,$5,$6,$7)',[svc.id,source.nas_id,'expired-fixture',source.encrypted_password,source.profile_name,source.expected_rate,'RADIUS']);
        await savePolicy(svc.id,{enabled:true,cycle_days:30,tax_bps:0,restricted_profile:'renewal-only',restricted_rate:'128k/128k',network_reviewed:true,reason:'Enable unpaid restricted fixture'},'lab');
        await Promise.all([issueCurrentInvoice(svc.id),issueCurrentInvoice(svc.id)]);
        assert.equal((await db.query('SELECT id FROM billing_invoices WHERE service_id=$1',[svc.id])).rowCount,1);
        await reconcileAccess(svc.id);
        assert.equal((await db.query("SELECT operation FROM service_network_jobs WHERE service_id=$1 AND status='PENDING'",[svc.id])).rows[0].operation,'RESTRICT');
        // Simulate only the completed worker DB state. No router is contacted by this lab.
        await db.query("UPDATE subscriber_services SET status='ACTIVE' WHERE id=$1",[svc.id]);
        const response=await request(app).post('/internal/radius/'+ta.slug+'/authorize').auth('billing','tenant-a-radius-token-abcdefghijklmnopqrstuvwxyz').send({username:'expired-fixture',nas_ip:'127.0.0.1',policy_version:'2'});
        assert.equal(response.status,200);assert.equal(response.body['reply:Mikrotik-Group'].value[0],'renewal-only');assert.equal(response.body['reply:Mikrotik-Rate-Limit'].value[0],'128k/128k');
        return {svc,source};
    });
    pass('concurrent renewal invoice generation is idempotent; unpaid PPPoE queues restriction and RADIUS returns only the renewal profile');
    const connection=require('../../services/pppoeConnection');
    const owner=(await db.registryQuery("SELECT id FROM platform.users WHERE role='SUPER_ADMIN' LIMIT 1")).rows[0];
    await connection.saveNetwork(ta.id,{network:'10.20.0.0/16',routed_source_confirmed:true,reason:'Configure disposable routed source network'},owner.id);
    await assert.rejects(connection.saveNetwork(tb.id,{network:'10.20.1.0/24',routed_source_confirmed:true,reason:'Reject overlapping network from another ISP'},owner.id),err=>err.status===409);
    const framed='10.20.0.7',peer={socket:{remoteAddress:framed}};
    const axios=require('axios'),realGet=axios.get;
    axios.get=async()=>({data:[{address:framed,name:'expired-fixture',service:'pppoe'}]});
    try{await run(ta,async()=>{
        await db.query(`INSERT INTO radius_sessions(nas_id,service_id,unique_session_id,session_id,username,started_at,last_event_at,framed_ip) VALUES($1,$2,'portal-session','portal-session','expired-fixture',NOW(),NOW(),$3::inet)`,[expiredFixture.source.nas_id,expiredFixture.svc.id,framed]);
        const detected=await connection.identify(peer);assert.equal(detected.service_id,expiredFixture.svc.id);
        assert.equal((await connection.packageSummary(detected.service_id)).amount_minor,'10000');
        assert.equal(await connection.identify({socket:{remoteAddress:'127.0.0.1'},ip:framed,headers:{'x-forwarded-for':framed}}),null);
        assert.equal(await connection.identify(peer,{ip:framed,sub:detected.service_id,session_id:'previous-session'}),null);
    });
    assert.equal(await run(tb,()=>connection.identify(peer)),null);
    }finally{axios.get=realGet;}
    const spoof=await request(app).post('/api/subscriber/connection').set('X-ISP-Slug',ta.slug).set('X-Forwarded-For',framed).send({service_id:expiredFixture.svc.id,ip:framed});assert.equal(spoof.status,409);
    pass('routed network ranges cannot overlap ISPs; connection identity uses one fresh RADIUS session and rejects forwarded-IP/browser spoofing');
    await run(ta,async()=>{
        const svc=expiredFixture.svc.id;
        const old=await require('../../services/invoicing').issueInvoice({service_id:svc,request_key:'old-invoice-for-package-only',description:'Historical unpaid invoice',period_start:'2001-01-01',period_end:'2001-02-01',due_date:'2001-01-01',subtotal_minor:'10000',tax_bps:0},'lab',null);
        const current=(await db.query("SELECT id FROM billing_invoices WHERE service_id=$1 AND period_end>(NOW() AT TIME ZONE 'Africa/Nairobi')::date",[svc])).rows[0];
        await db.query(`INSERT INTO transactions(provider,reference_id,phone,amount,plan_id,service_id,billing_invoice_id) VALUES('MPESA_DARAJA','LAB-PACKAGE-ONLY','254712345678',100,$1,$2,$3)`,[da.plan.id,svc,current.id]);
        await finalizeTransaction({referenceId:'LAB-PACKAGE-ONLY',newReferenceId:'LABPACKAGE01',provider:'MPESA_DARAJA',isSuccess:true,amount:100,phone:'254712345678',rawPayload:{}});
        await allocateServiceFunds(svc);
        assert.equal((await db.query('SELECT outstanding_minor FROM billing_invoice_balances WHERE id=$1',[current.id])).rows[0].outstanding_minor,'0');
        assert.equal((await db.query('SELECT outstanding_minor FROM billing_invoice_balances WHERE id=$1',[old.invoice.id])).rows[0].outstanding_minor,'10000');
    });
    pass('connection-only package payment settles its assigned invoice without paying historical arrears');

};
