'use strict';

/**
 * middleware/verifyAggregatorSignature.js
 * Verifies the HMAC signature header sent by the aggregator against the
 * raw request body, using the webhook secret from gateways_config (falls
 * back to config.aggregator.webhookSecret if no DB row is configured yet).
 */

const crypto = require('crypto');
const { query } = require('../db');
const config = require('../config/env');
const logger = require('../utils/logger');

const SIGNATURE_HEADER = 'x-webhook-signature';

async function resolveWebhookSecret() {
    if (require('../utils/tenantContext').enabled()) return (await require('../services/tenantGateways').gateway('aggregator')).webhookSecret || null;
    const gatewayResult = await query(
        `SELECT credentials_json FROM gateways_config
         WHERE provider_name = 'AIRTEL_MONEY' AND is_active = TRUE LIMIT 1`
    );

    if (gatewayResult.rowCount > 0 && gatewayResult.rows[0].credentials_json?.webhook_secret) {
        return require('../utils/crypto').decryptSecret(gatewayResult.rows[0].credentials_json.webhook_secret);
    }

    return config.aggregator.webhookSecret || null;
}

async function verifyAggregatorSignature(req, res, next) {
    try {
        const signature = req.get(SIGNATURE_HEADER);

        if (!signature) {
            return res.status(400).json({ error: 'Missing webhook signature header.' });
        }

        if (!req.rawBody) {
            logger.error('[SIG VERIFY] req.rawBody is undefined — check express.json() verify() wiring.');
            return res.status(500).json({ error: 'Server misconfiguration: raw body unavailable for signature check.' });
        }

        const webhookSecret = await resolveWebhookSecret();
        if (!webhookSecret) {
            logger.error('[SIG VERIFY] No aggregator webhook secret configured (DB or env).');
            return res.status(500).json({ error: 'Aggregator webhook secret not configured.' });
        }

        const expectedSignature = crypto.createHmac('sha512', webhookSecret).update(req.rawBody).digest('hex');

        const providedBuffer = Buffer.from(signature, 'utf8');
        const expectedBuffer = Buffer.from(expectedSignature, 'utf8');

        const isValid =
            providedBuffer.length === expectedBuffer.length &&
            crypto.timingSafeEqual(providedBuffer, expectedBuffer);

        if (!isValid) {
            logger.warn('[SIG VERIFY] Invalid aggregator webhook signature received.');
            return res.status(401).json({ error: 'Invalid webhook signature.' });
        }

        return next();
    } catch (err) {
        logger.error({ err }, '[SIG VERIFY] Unexpected error verifying signature');
        return res.status(500).json({ error: 'Signature verification failed.' });
    }
}

module.exports = { verifyAggregatorSignature };
