'use strict';

const express = require('express');
const { listPackages, initiatePayment, getTransactionStatus } = require('../controllers/publicController');
const { publicApiLimiter, paymentInitiationLimiter } = require('../middleware/rateLimiter');

const router = express.Router();
const { resolveTenant } = require('../middleware/tenantScope');

router.get('/packages', resolveTenant, publicApiLimiter, listPackages);
router.post('/payments/initiate', resolveTenant, paymentInitiationLimiter, initiatePayment);
router.get('/status/:checkoutRequestId', resolveTenant, publicApiLimiter, getTransactionStatus);

module.exports = router;
