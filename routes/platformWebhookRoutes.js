'use strict';
const express = require('express');
const { webhookLimiter } = require('../middleware/rateLimiter');
const { verifyMpesaSource } = require('../middleware/verifyMpesaSource');
const router = express.Router();

router.post('/mpesa', webhookLimiter, verifyMpesaSource, async (req,res) => {
    try { await require('../services/platformPayments').settleCallback(req.body); return res.json({ ResultCode: 0, ResultDesc: 'Success' }); }
    catch (err) { return res.status(err.status === 400 ? 400 : 503).json({ error: err.status ? err.message : 'Temporary platform payment processing failure.' }); }
});
module.exports = router;
