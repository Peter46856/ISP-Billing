'use strict';

/**
 * controllers/webhookController.js
 * Route A: /webhooks/mpesa      - raw Safaricom Daraja 3.0 STK callback
 * Route B: /webhooks/aggregator - unified aggregator callback
 */

const { finalizeTransaction } = require('../services/transactionProcessor');
const { normalizeKenyanPhone } = require('../utils/phoneNormalizer');
const logger = require('../utils/logger');
const { receivePaymentEvent } = require('../services/paymentEventInbox');

function extractMetadataValue(items, name) {
    if (!Array.isArray(items)) return undefined;
    const found = items.find((item) => item && item.Name === name);
    return found ? found.Value : undefined;
}

async function handleMpesaWebhook(req, res) {
    const ackSuccess = { ResultCode: 0, ResultDesc: 'Success' };

    try {
        const body = req.body;

        if (!body || !body.Body || !body.Body.stkCallback) {
            logger.error({ body }, '[MPESA WEBHOOK] Malformed payload — missing Body.stkCallback');
            return res.status(400).json({ error: 'Invalid M-Pesa callback.' });
        }

        const stkCallback = body.Body.stkCallback;
        const { MerchantRequestID, CheckoutRequestID, ResultCode, ResultDesc } = stkCallback;

        if (!CheckoutRequestID || !Number.isInteger(Number(ResultCode)) || ResultCode === null || ResultCode === undefined || ResultCode === '') {
            logger.error({ stkCallback }, '[MPESA WEBHOOK] Missing CheckoutRequestID');
            return res.status(400).json({ error: 'Invalid M-Pesa callback.' });
        }

        const isSuccess = Number(ResultCode) === 0;
        let amount = null;
        let phone = null;
        let mpesaReceiptNumber = null;

        if (isSuccess) {
            const items = stkCallback.CallbackMetadata?.Item;
            amount = extractMetadataValue(items, 'Amount');
            const rawPhone = extractMetadataValue(items, 'PhoneNumber');
            mpesaReceiptNumber = extractMetadataValue(items, 'MpesaReceiptNumber');

            if (amount === undefined || rawPhone === undefined || !mpesaReceiptNumber) {
                logger.error({ CheckoutRequestID }, '[MPESA WEBHOOK] Success callback missing required metadata fields');
                return res.status(400).json({ error: 'Invalid M-Pesa callback.' });
            }

            try {
                phone = normalizeKenyanPhone(rawPhone);
            } catch (phoneErr) {
                logger.error({ err: phoneErr }, '[MPESA WEBHOOK] Phone normalization failed');
                return res.status(400).json({ error: 'Invalid M-Pesa callback.' });
            }
        }

        logger.info({ MerchantRequestID, CheckoutRequestID, ResultCode, ResultDesc }, '[MPESA WEBHOOK] Received callback');

        const result = await finalizeTransaction({
            referenceId: CheckoutRequestID,
            newReferenceId: mpesaReceiptNumber,
            isSuccess,
            resultDescription: ResultDesc,
            amount: Number(amount),
            phone,
            provider: 'MPESA_DARAJA',
            rawPayload: body,
        });

        if (result.status === 'IGNORED') return res.status(409).json({ error: 'Failure event does not match a pending payment.' });
        return res.status(200).json(ackSuccess);
    } catch (err) {
        logger.error({ err }, '[MPESA WEBHOOK][ERROR]');
        return res.status(500).json({ error: err.message });
    }
}

const AGGREGATOR_SUCCESS_STATUSES = new Set(['success', 'successful', 'completed', 'paid']);
const AGGREGATOR_FAILURE_STATUSES = new Set(['failed', 'cancelled', 'canceled', 'reversed', 'timeout', 'declined']);

async function handleAggregatorWebhook(req, res) {
    try {
        const payload = req.body;
        const data = payload?.data;

        if (!data || !data.reference || data.amount === undefined || !data.status) {
            logger.error({ payload }, '[AGGREGATOR WEBHOOK] Malformed payload');
            return res.status(400).json({ error: 'Malformed aggregator payload.' });
        }

        const statusNormalized = String(data.status).toLowerCase();
        if (statusNormalized === 'reversed') {
            return res.status(409).json({ error: 'Reversal requires financial and service review.' });
        }
        const isSuccess = AGGREGATOR_SUCCESS_STATUSES.has(statusNormalized);
        const isFailure = AGGREGATOR_FAILURE_STATUSES.has(statusNormalized);

        if (!isSuccess && !isFailure) {
            logger.info({ reference: data.reference, statusNormalized }, '[AGGREGATOR WEBHOOK] Non-terminal status, no action taken');
            return res.status(200).json({ received: true });
        }

        let phone = null;
        const rawPhone = data.customer?.phone_number || data.customer?.phone || data.phone;
        if (isSuccess) {
            if (!rawPhone) {
                logger.error({ reference: data.reference }, '[AGGREGATOR WEBHOOK] Success callback missing customer phone');
                return res.status(400).json({ error: 'Missing customer phone number.' });
            }
            try {
                phone = normalizeKenyanPhone(rawPhone);
            } catch (phoneErr) {
                logger.error({ err: phoneErr }, '[AGGREGATOR WEBHOOK] Phone normalization failed');
                return res.status(400).json({ error: 'Invalid phone number format.' });
            }
        }

        logger.info({ event: payload.event, reference: data.reference, statusNormalized }, '[AGGREGATOR WEBHOOK] Received callback');

        const result = await finalizeTransaction({
            referenceId: data.reference,
            newReferenceId: data.reference,
            isSuccess,
            resultDescription: data.gateway_response || statusNormalized,
            amount: Number(data.amount),
            phone,
            provider: 'AIRTEL_MONEY',
            rawPayload: payload,
        });

        if (result.status === 'IGNORED') return res.status(409).json({ error: 'Failure event does not match a pending payment.' });
        return res.status(200).json({ received: true, status: result.status });
    } catch (err) {
        logger.error({ err }, '[AGGREGATOR WEBHOOK][ERROR]');
        return res.status(500).json({ error: err.message });
    }
}

module.exports = {
    processMpesaEvent: handleMpesaWebhook,
    processAggregatorEvent: handleAggregatorWebhook,
    handleMpesaWebhook: (req, res) => receivePaymentEvent('MPESA_DARAJA', req, res),
    handleAggregatorWebhook: (req, res) => receivePaymentEvent('AIRTEL_MONEY', req, res),
};
