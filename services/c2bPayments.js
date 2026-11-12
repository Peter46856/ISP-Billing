'use strict';
const crypto=require('crypto');
const {query,withTransaction}=require('../db');
const {gateway}=require('./tenantGateways');
const {reactToServicePayment}=require('./accessReaction');
const error=(message,status=400)=>Object.assign(new Error(message),{status});
function minorUnits(value){
    if(typeof value!=='string'||!/^\d{1,10}(\.\d{1,2})?$/.test(value))throw error('Invalid payment amount.');
    const [whole,fraction='']=value.split('.');const n=BigInt(whole)*100n+BigInt(fraction.padEnd(2,'0'));
    if(n<=0n||n>999999999999n)throw error('Payment amount outside supported range.');return n.toString();
}
function normalize(body){
    if(!body||typeof body.TransID!=='string'||!/^[A-Z0-9]{8,30}$/.test(body.TransID)||typeof body.BusinessShortCode!=='string'||!/^\d{1,20}$/.test(body.BusinessShortCode)||typeof body.BillRefNumber!=='string'||!body.BillRefNumber.trim()||body.BillRefNumber.length>100||body.TransactionType!=='Pay Bill')throw error('Invalid C2B confirmation.');
    return {receipt:body.TransID,shortcode:body.BusinessShortCode,account:body.BillRefNumber.trim().toUpperCase(),minor:minorUnits(body.TransAmount)};
}
async function audit(client,actor,id,details){await client.query(`INSERT INTO admin_audit_log(admin_username,action,resource_type,resource_id,details_json) VALUES($1,'MATCH_C2B_PAYMENT','mpesa_c2b_payments',$2,$3)`,[actor,id,JSON.stringify(details)]);}
async function attach(client,payment,service,actor){
    if(service.access_type!=='PPPOE')throw error('PayBill service must be PPPoE.',409);
    await require('./mpesaReceiptClaims').claimReceipt(client,payment.receipt_number,'C2B');
    const receipt=(await client.query(`INSERT INTO billing_receipts(subscriber_id,source,external_reference,amount_minor,reason) VALUES($1,'MPESA_C2B',$2,$3,$4) RETURNING id`,[service.subscriber_id,payment.receipt_number,payment.amount_minor,'Confirmed PayBill payment to permanent service account'])).rows[0];
    await client.query(`UPDATE mpesa_c2b_payments SET service_id=$1,receipt_id=$2,status='MATCHED' WHERE id=$3`,[service.id,receipt.id,payment.id]);
    await audit(client,actor,payment.id,{service_id:service.id,receipt_id:receipt.id});
    return {...payment,service_id:service.id,receipt_id:receipt.id,status:'MATCHED'};
}
async function settlementShortcode(){
    // Disabling new charges must not discard money already received by the PayBill.
    const saved=await query("SELECT credentials_json->>'shortcode' AS shortcode FROM gateways_config WHERE provider_name='MPESA_DARAJA'");
    if(saved.rowCount){if(!/^\d{1,20}$/.test(saved.rows[0].shortcode||''))throw error('PayBill settlement shortcode is not configured.',503);return saved.rows[0].shortcode;}
    return String((await gateway('mpesa')).shortcode);
}
async function receiveConfirmation(body){
    const input=normalize(body),mpesa={shortcode:await settlementShortcode()};
    if(input.shortcode!==String(mpesa.shortcode))throw error('PayBill shortcode does not match this ISP.',403);
    const result=await withTransaction(async client=>{
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['c2b:'+input.receipt]);
        const prior=(await client.query('SELECT * FROM mpesa_c2b_payments WHERE receipt_number=$1',[input.receipt])).rows[0];
        if(prior){if(prior.shortcode!==input.shortcode||prior.account_reference!==input.account||prior.amount_minor!==input.minor)throw error('Conflicting receipt replay.',409);return {payment:prior,replayed:true};}
        let payment=(await client.query(`INSERT INTO mpesa_c2b_payments(receipt_number,shortcode,account_reference,amount_minor,status) VALUES($1,$2,$3,$4,'REVIEW') RETURNING *`,[input.receipt,input.shortcode,input.account,input.minor])).rows[0];
        const services=await client.query(`SELECT id,subscriber_id,access_type FROM subscriber_services WHERE billing_account=$1 AND access_type='PPPOE' FOR SHARE`,[input.account]);
        if(services.rowCount===1){
            const used=await client.query('SELECT receipt_number FROM mpesa_receipt_claims WHERE receipt_number=$1',[payment.receipt_number]);
            if(!used.rowCount)payment=await attach(client,payment,services.rows[0],'mpesa-c2b');
        }
        return {payment,replayed:false};
    });
    if(!result.replayed&&result.payment?.service_id)await reactToServicePayment(result.payment.service_id);
    return result;
}
async function matchPayment(id,body,actor){
    if(!/^[a-f0-9-]{36}$/i.test(id)||!/^P(?:[0-9]{10}|[A-F0-9]{16})$/.test(body?.billing_account||'')||typeof body.reason!=='string'||body.reason.trim().length<10||body.reason.length>1000)throw error('Receipt ID, permanent billing account and reason required.');
    const result=await withTransaction(async client=>{
        const payment=(await client.query('SELECT * FROM mpesa_c2b_payments WHERE id=$1 FOR UPDATE',[id])).rows[0];if(!payment)throw error('Payment not found.',404);if(payment.receipt_id)throw error('Payment already matched; reassignment is not permitted.',409);
        const service=(await client.query(`SELECT id,subscriber_id,access_type FROM subscriber_services WHERE billing_account=$1 FOR SHARE`,[body.billing_account])).rows[0];if(!service)throw error('Service account not found.',404);
        const attached=await attach(client,payment,service,actor);await audit(client,actor,id,{reason:body.reason.trim(),original_reference:payment.account_reference});return attached;
    });
    await reactToServicePayment(result.service_id);
    return result;
}
// All invoice/receipt writers lock receipts before invoices. Allocate only to the
// service named by the PayBill account, never another service sharing its phone.
async function allocateServiceFunds(serviceId){
    return withTransaction(async client=>{
        const receipts=await client.query(`SELECT r.id,r.target_invoice_id FROM billing_receipts r LEFT JOIN mpesa_c2b_payments p ON p.receipt_id=r.id LEFT JOIN transactions t ON t.id=r.transaction_id WHERE (p.service_id=$1 OR t.service_id=$1) AND NOT EXISTS (SELECT 1 FROM billing_receipt_auto_holds h WHERE h.receipt_id=r.id) ORDER BY r.created_at,r.id FOR UPDATE OF r`,[serviceId]);
        for(const r of receipts.rows){
            const available=(await client.query('SELECT unallocated_minor FROM billing_receipt_balances WHERE id=$1',[r.id])).rows[0];let left=BigInt(available.unallocated_minor);
            if(left===0n)continue;
            const invoices=await client.query('SELECT id FROM billing_invoices WHERE service_id=$1 AND ($2::uuid IS NULL OR id=$2) ORDER BY period_start,id FOR UPDATE',[serviceId,r.target_invoice_id||null]);
            for(const invoice of invoices.rows){
                const balance=(await client.query('SELECT outstanding_minor FROM billing_invoice_balances WHERE id=$1',[invoice.id])).rows[0],due=BigInt(balance.outstanding_minor),take=left<due?left:due;
                if(take>0n){const a=(await client.query(`INSERT INTO billing_allocations(receipt_id,invoice_id,request_key,amount_minor,reason) VALUES($1,$2,$3,$4,'Automatic service-account PayBill allocation') RETURNING id`,[r.id,invoice.id,'c2b:'+crypto.randomUUID(),take.toString()])).rows[0];await audit(client,'service-billing-worker',a.id,{receipt_id:r.id,invoice_id:invoice.id,amount_minor:take.toString()});left-=take;}
                if(left===0n)break;
            }
        }
    });
}
module.exports={minorUnits,normalize,receiveConfirmation,matchPayment,allocateServiceFunds};
