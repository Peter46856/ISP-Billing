'use strict';

const express = require('express');
const { handleMpesaWebhook, handleAggregatorWebhook } = require('../controllers/webhookController');
const { verifyAggregatorSignature } = require('../middleware/verifyAggregatorSignature');
const { verifyMpesaSource } = require('../middleware/verifyMpesaSource');
const { webhookLimiter } = require('../middleware/rateLimiter');

const { resolveTenant } = require('../middleware/tenantScope');
const router = express.Router({ mergeParams: true });

router.post('/mpesa/c2b/confirmation', resolveTenant, webhookLimiter, require('../middleware/requireC2bSource').requireC2bSource, async(req,res)=>{
    try {await require('../services/c2bPayments').receiveConfirmation(req.body);return res.json({ResultCode:0,ResultDesc:'Accepted'});}
    catch(err){return res.status(err.status||503).json({ResultCode:1,ResultDesc:err.status?'Payment could not be accepted; review configuration and receipt.':'Temporarily unavailable; retry confirmation.'});}
});
router.post('/mpesa/c2b/validation', resolveTenant, webhookLimiter, require('../middleware/requireC2bSource').requireC2bSource, async(req,res)=>{
    try {const mpesa=await require('../services/tenantGateways').gateway('mpesa');if(String(req.body?.BusinessShortCode)!==String(mpesa.shortcode))return res.json({ResultCode:'C2B00012',ResultDesc:'Invalid shortcode'});
        const account=typeof req.body?.BillRefNumber==='string'?req.body.BillRefNumber.trim().toUpperCase():'';
        const found=await require('../db').query("SELECT id FROM subscriber_services WHERE billing_account=$1 AND access_type='PPPOE'",[account]);return res.json(found.rowCount===1?{ResultCode:0,ResultDesc:'Accepted'}:{ResultCode:'C2B00012',ResultDesc:'Invalid service account'});
    }catch(_err){return res.status(503).json({ResultCode:1,ResultDesc:'Validation unavailable'});}
});
router.post('/mpesa', resolveTenant, webhookLimiter, verifyMpesaSource, handleMpesaWebhook);
router.post('/aggregator', resolveTenant, webhookLimiter, verifyAggregatorSignature, handleAggregatorWebhook);

module.exports = router;
