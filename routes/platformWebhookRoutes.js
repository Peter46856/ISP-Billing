'use strict';
const express = require('express');
const { webhookLimiter } = require('../middleware/rateLimiter');
const { verifyMpesaSource } = require('../middleware/verifyMpesaSource');
const { receivePlatformPaymentEvent } = require('../services/platformPaymentEventInbox');
const router = express.Router();

// Persist first, settle in the worker. The route must never perform financial
// settlement inline: a database hiccup after a successful settlement would
// make Safaricom retry and could double-credit the platform invoice.
router.post('/mpesa', webhookLimiter, verifyMpesaSource, receivePlatformPaymentEvent);
module.exports = router;
