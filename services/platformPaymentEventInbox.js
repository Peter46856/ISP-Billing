'use strict';

/**
 * services/platformPaymentEventInbox.js
 *
 * Durable inbox for the platform's own M-Pesa collection account (the
 * software-subscription invoices the platform owner charges ISPs). The HTTP
 * route only persists the callback and acknowledges it; settlement happens
 * in workers/paymentEventWorker.js. This mirrors the tenant-level inbox so a
 * transient database or provider failure cannot lose a real payment.
 */

const crypto = require('crypto');
const { registryQuery } = require('../db');
const { canonicalJson } = require('./paymentEventInbox');
const logger = require('../utils/logger');

async function receivePlatformPaymentEvent(req, res) {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        return res.status(400).json({ error: 'Expected a callback object.' });
    }
    try {
        const hash = crypto.createHash('sha256').update(canonicalJson(req.body)).digest('hex');
        await registryQuery(`INSERT INTO platform.payment_events (provider, payload_hash, payload)
                             VALUES ('MPESA_DARAJA', $1, $2)
                             ON CONFLICT (provider, payload_hash) DO NOTHING`,
        [hash, JSON.stringify(req.body)]);
        // Acknowledge only after durable storage. Validation and settlement
        // happen in the worker.
        return res.status(200).json({ ResultCode: 0, ResultDesc: 'Success' });
    } catch (err) {
        logger.error({ err }, '[PLATFORM PAYMENT INBOX] Could not persist callback');
        return res.status(503).json({ error: 'Callback storage unavailable.' });
    }
}

module.exports = { receivePlatformPaymentEvent };
