'use strict';
const express=require('express');
const crypto=require('crypto');
const jwt=require('jsonwebtoken');
const rateLimit=require('express-rate-limit');
const {query}=require('../db');
const {decryptSecret}=require('../utils/crypto');
const {currentTenant}=require('../utils/tenantContext');
const config=require('../config/env');
const {resolveTenant}=require('../middleware/tenantScope');
const {normalizeKenyanPhone}=require('../utils/phoneNormalizer');
const {publicApiLimiter,paymentInitiationLimiter}=require('../middleware/rateLimiter');
const router=express.Router();
router.use((_req,res,next)=>{res.set('Cache-Control','no-store');next();},(req,res,next)=>req.path==='/connection'?require('../services/pppoeConnection').resolveNetworkTenant(req,res,next):resolveTenant(req,res,next),publicApiLimiter);
const loginLimit=rateLimit({windowMs:60000,max:5,standardHeaders:true,legacyHeaders:false,skipSuccessfulRequests:true});
const issuer='hotspot-subscriber',audience='pppoe-renewal',connectionAudience='pppoe-connection-payment';
const connection=require('../services/pppoeConnection');
router.post('/connection',async(req,res)=>{
    try{const detected=await connection.identify(req);if(!detected)return res.status(409).json({error:'This PPPoE connection could not be identified. Connect through your ISP’s renewal network or use account sign-in.'});
        const summary=await connection.packageSummary(detected.service_id);if(!summary)return res.status(409).json({error:'Subscription unavailable.'});
        const token=jwt.sign({sub:detected.service_id,tenant_id:currentTenant().id,session_id:detected.session_id,ip:detected.ip},config.auth.jwtSecret,{algorithm:'HS256',expiresIn:'5m',issuer,audience:connectionAudience});return res.json({token,isp_slug:currentTenant().slug,package:summary});
    }catch(_err){return res.status(503).json({error:'Connection identification is temporarily unavailable.'});}
});
router.post('/login',loginLimit,async(req,res)=>{
    const account=req.body?.billing_account,password=req.body?.password;
    if(typeof account!=='string'||!/^P(?:[0-9]{10}|[A-Fa-f0-9]{16})$/.test(account)||typeof password!=='string'||password.length<1||password.length>128)return res.status(401).json({error:'Invalid account or password.'});
    try{
        const result=await query(`SELECT s.id,c.encrypted_password FROM subscriber_services s JOIN service_network_configs c ON c.service_id=s.id WHERE s.billing_account=$1 AND s.access_type='PPPOE'`,[account.toUpperCase()]);
        const expected=crypto.createHash('sha256').update(result.rowCount===1?decryptSecret(result.rows[0].encrypted_password):crypto.randomBytes(32)).digest(),actual=crypto.createHash('sha256').update(password).digest();
        if(!crypto.timingSafeEqual(expected,actual)||result.rowCount!==1)return res.status(401).json({error:'Invalid account or password.'});
        return res.json({token:jwt.sign({sub:result.rows[0].id,tenant_id:currentTenant()?.id||'legacy'},config.auth.jwtSecret,{algorithm:'HS256',expiresIn:'15m',issuer,audience})});
    }catch(_err){return res.status(503).json({error:'Subscriber sign-in unavailable.'});}
});
router.use(async(req,res,next)=>{
    try{const token=(req.headers.authorization||'').replace(/^Bearer /,'');const claims=jwt.verify(token,config.auth.jwtSecret,{algorithms:['HS256'],issuer,audience:[audience,connectionAudience]});if(claims.tenant_id!==(currentTenant()?.id||'legacy'))throw new Error();
        req.serviceId=claims.sub;req.connectionOnly=claims.aud===connectionAudience;
        if(req.connectionOnly&&!await connection.identify(req,claims))throw new Error();return next();
    }catch(_err){return res.status(401).json({error:'Reconnect through your PPPoE renewal network or sign in to your service account.'});}
});
router.get('/account',async(req,res)=>{
    try{
        if(req.connectionOnly)return res.json({package:await connection.packageSummary(req.serviceId)});
        const service=(await query(`SELECT s.billing_account,s.service_reference,s.status,p.plan_name FROM subscriber_services s JOIN pricing_plans p ON p.id=s.plan_id WHERE s.id=$1 AND s.access_type='PPPOE'`,[req.serviceId])).rows[0];if(!service)return res.status(404).json({error:'Service not found.'});
        const invoices=(await query('SELECT invoice_number,period_start,period_end,due_date,total_minor::text,outstanding_minor::text,payment_status FROM billing_invoice_balances WHERE service_id=$1 ORDER BY period_start DESC LIMIT 24',[req.serviceId])).rows;
        const policy=(await query('SELECT enabled,manual_hold,applied_mode FROM service_billing_policies WHERE service_id=$1',[req.serviceId])).rows[0]||null;
        let paybill=null;try{paybill=String((await require('../services/tenantGateways').gateway('mpesa')).shortcode);}catch(_err){/* No gateway credentials are exposed. */}
        return res.json({service,invoices,policy,paybill});
    }catch(_err){return res.status(503).json({error:'Account information unavailable.'});}
});
router.post('/pay',paymentInitiationLimiter,async(req,res)=>{
    try{
        let phone;try{phone=normalizeKenyanPhone(req.body?.phone);}catch(_err){return res.status(400).json({error:'Enter a valid Kenyan mobile-money phone number.'});}
        const service=(await query(req.connectionOnly?`SELECT s.id,s.plan_id,s.billing_account,i.id AS invoice_id,i.outstanding_minor::text AS due
            FROM subscriber_services s JOIN billing_invoice_balances i ON i.service_id=s.id WHERE s.id=$1 AND s.access_type='PPPOE'
            AND i.period_start<=(NOW() AT TIME ZONE 'Africa/Nairobi')::date AND i.period_end>(NOW() AT TIME ZONE 'Africa/Nairobi')::date ORDER BY i.period_start DESC LIMIT 1`:
            `SELECT s.id,s.plan_id,s.billing_account,COALESCE(SUM(i.outstanding_minor),0)::bigint::text AS due FROM subscriber_services s LEFT JOIN billing_invoice_balances i ON i.service_id=s.id WHERE s.id=$1 AND s.access_type='PPPOE' GROUP BY s.id`,[req.serviceId])).rows[0];
        if(!service||BigInt(service.due)<=0n)return res.status(409).json({error:'No outstanding invoice. Ask your ISP to issue your renewal invoice.'});
        if(BigInt(service.due)%100n!==0n)return res.status(409).json({error:'This balance requires a PayBill payment; STK supports whole KES amounts.'});
        const provider=req.body?.provider||'mpesa';if(!['mpesa','airtel'].includes(provider))return res.status(400).json({error:'Choose M-Pesa or Airtel Money.'});
        const params={planId:service.plan_id,amount:Number(BigInt(service.due)/100n),phone,serviceId:service.id,billingAccount:service.billing_account,...(req.connectionOnly?{invoiceId:service.invoice_id}:{})};
        const result=provider==='mpesa'?await require('../services/mpesaService').initiateStkPush(params):await require('../services/aggregatorService').initiateAggregatorCharge(params);
        return res.status(202).json({checkout_request_id:result.checkoutRequestId||result.reference,message:'Approve the request on your phone. Access changes only after payment confirmation and provisioning.'});
    }catch(_err){return res.status(503).json({error:'Payment request unavailable. Check your account before retrying.'});}
});
module.exports=router;
