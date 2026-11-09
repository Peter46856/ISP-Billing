'use strict';
const crypto = require('crypto');
const { query } = require('../db');
const logger = require('../utils/logger');

// JSON key ordering must not turn a redelivered event into a different event.
function canonicalJson(value) {
    if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
    if (value && typeof value === 'object') {
        return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
    }
    return JSON.stringify(value);
}

async function receivePaymentEvent(provider, req, res) {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        return res.status(400).json({ error: 'Expected a callback object.' });
    }
    try {
        const hash = crypto.createHash('sha256').update(canonicalJson(req.body)).digest('hex');
        await query(`INSERT INTO payment_events (provider, payload_hash, payload)
                     VALUES ($1, $2, $3) ON CONFLICT (provider, payload_hash) DO NOTHING`,
        [provider, hash, JSON.stringify(req.body)]);
        // Acknowledge only after durable storage. Validation and settlement happen in the worker.
        return res.status(200).json(provider === 'MPESA_DARAJA'
            ? { ResultCode: 0, ResultDesc: 'Success' } : { received: true });
    } catch (err) {
        logger.error({ err }, '[PAYMENT INBOX] Could not persist callback');
        return res.status(503).json({ error: 'Callback storage unavailable.' });
    }
}
module.exports = { receivePaymentEvent, canonicalJson };
