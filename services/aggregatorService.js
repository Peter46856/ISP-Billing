'use strict';

/**
 * services/aggregatorService.js
 *
 * Initiates a payment charge through the configured aggregator (e.g.
 * IntaSend/Paystack-style unified API) for Airtel Money or card. This
 * pairs with controllers/webhookController.js handleAggregatorWebhook,
 * which was previously receiving callbacks with no corresponding
 * initiation path ever creating the PENDING row it expects.
 */

const axios = require('axios');
const crypto = require('crypto');
const { gateway } = require('./tenantGateways');
const { query } = require('../db');
const logger = require('../utils/logger');

/**
 * Initiates a charge request against the aggregator and inserts the
 * corresponding PENDING transaction row keyed by the generated reference.
 *
 * @param {object} params
 * @param {number} params.planId
 * @param {number} params.amount
 * @param {string} params.phone - normalized 2547XXXXXXXX / 2541XXXXXXXX
 * @returns {Promise<{reference: string}>}
 */
async function initiateAggregatorCharge({ planId, amount, phone, serviceId, invoiceId = null }) {
    const { apiKey, baseUrl } = await gateway('aggregator');

    if (!apiKey || !baseUrl) {
        throw new Error('[AGGREGATOR] AGGREGATOR_API_KEY / AGGREGATOR_BASE_URL are not configured.');
    }

    // Generate our own idempotent reference up front so we can create the
    // PENDING row before calling out, and pass the same reference to the
    // aggregator to correlate its webhook back to this transaction.
    const reference = `TXN-${crypto.randomBytes(8).toString('hex')}`;

    if(serviceId)await query(`INSERT INTO transactions(provider,reference_id,phone,amount,status,plan_id,service_id,billing_invoice_id) VALUES('AIRTEL_MONEY',$1,$2,$3,'PENDING',$4,$5,$6)`,[reference,phone,amount,planId,serviceId,invoiceId]);
    else await query(
        `INSERT INTO transactions (provider, reference_id, phone, amount, status, plan_id)
         VALUES ('AIRTEL_MONEY', $1, $2, $3, 'PENDING', $4)`,
        [reference, phone, amount, planId]
    );

    try {
        await axios.post(
            `${baseUrl}/charge`,
            {
                reference,
                amount: Math.round(Number(amount)),
                currency: 'KES',
                phone_number: phone,
                channel: 'mobile_money',
            },
            {
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    'Content-Type': 'application/json',
                },
                timeout: 15000,
            }
        );
    } catch (err) {
        // Roll the transaction row to FAILED rather than leaving an orphaned
        // PENDING row if the aggregator rejected the request outright
        // (e.g. bad phone number, insufficient aggregator balance).
        await query(
            `UPDATE transactions SET status = 'FAILED', updated_at = NOW() WHERE reference_id = $1`,
            [reference]
        );

        const aggregatorError = err.response?.data;
        // The payer phone is personal data; log the reference only so support
        // can trace the attempt without copying a phone number into the log store.
        logger.warn({ reference, status: err.response?.status || null }, '[AGGREGATOR] Charge initiation failed');
        throw new Error(
            aggregatorError?.message || 'Failed to reach the payment provider. Please try again shortly.'
        );
    }

    logger.info({ reference, amount }, '[AGGREGATOR] Charge initiated');

    return { reference };
}

module.exports = { initiateAggregatorCharge };
