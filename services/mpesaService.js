'use strict';

/**
 * services/mpesaService.js
 *
 * Safaricom Daraja 3.0 STK Push initiation. This was the missing piece
 * that made /webhooks/mpesa unreachable in practice — nothing in the
 * previous revision ever triggered an STK push, so no callback could
 * ever arrive. This service is called by controllers/publicController.js
 * POST /api/payments/initiate.
 */

const axios = require('axios');
const { gateway } = require('./tenantGateways');
const { currentTenant } = require('../utils/tenantContext');
const crypto = require('crypto');
const { query } = require('../db');
const logger = require('../utils/logger');

const tokens = new Map();

/**
 * Fetches (and caches) an OAuth access token from Daraja. Tokens are
 * valid for 3600s; we cache with a safety margin and refetch on expiry.
 */
async function getAccessToken() {
    const now = Date.now();
    const { consumerKey, consumerSecret, baseUrl } = await gateway('mpesa');
    const key = currentTenant()?.id || 'legacy';
    const signature = crypto.createHash('sha256').update(JSON.stringify([consumerKey, consumerSecret, baseUrl])).digest('hex');
    const cached = tokens.get(key);
    if (cached && cached.signature === signature && now < cached.expiresAt) return cached.token;
    if (!consumerKey || !consumerSecret) {
        throw new Error('[MPESA] MPESA_CONSUMER_KEY / MPESA_CONSUMER_SECRET are not configured.');
    }

    const credentials = Buffer.from(`${consumerKey}:${consumerSecret}`).toString('base64');

    let response;
    try { response = await axios.get(`${baseUrl}/oauth/v1/generate?grant_type=client_credentials`, {
        headers: { Authorization: `Basic ${credentials}` },
        timeout: 10000,
    }); } catch (_err) { throw new Error('M-Pesa OAuth request failed. Verify this ISP credentials and connectivity.'); }

    if (!response.data || !response.data.access_token) {
        throw new Error('[MPESA] OAuth token request did not return an access_token.');
    }

    const cachedToken = response.data.access_token;
    const expiresInSec = Number(response.data.expires_in) || 3600;
    // Refresh 60s before actual expiry to avoid a request failing mid-flight.
    tokens.set(key, { token: cachedToken, signature, expiresAt: now + (expiresInSec - 60) * 1000 });

    return cachedToken;
}

/**
 * Generates the Daraja STK Push password: base64(Shortcode + Passkey + Timestamp)
 * @param {string} timestamp - format YYYYMMDDHHmmss
 */
async function generateStkPassword(timestamp) {
    const { shortcode, passkey } = await gateway('mpesa');
    if (!shortcode || !passkey) {
        throw new Error('[MPESA] MPESA_SHORTCODE / MPESA_PASSKEY are not configured.');
    }
    return Buffer.from(`${shortcode}${passkey}${timestamp}`).toString('base64');
}

function generateDarajaTimestamp() {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Nairobi',
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return ['year', 'month', 'day', 'hour', 'minute', 'second'].map(key => values[key]).join('');
}

/**
 * Initiates an STK Push (Lipa Na M-Pesa Online) for the given phone/amount,
 * and inserts the corresponding PENDING transaction row keyed by the
 * resulting CheckoutRequestID so the webhook (Part 2) can locate it.
 *
 * @param {object} params
 * @param {number} params.planId
 * @param {number} params.amount
 * @param {string} params.phone - normalized 2547XXXXXXXX
 * @returns {Promise<{checkoutRequestId: string, merchantRequestId: string}>}
 */
async function initiateStkPush({ planId, amount, phone, serviceId, billingAccount, invoiceId = null }) {
    const { shortcode, callbackUrl, baseUrl } = await gateway('mpesa');

    if (!shortcode || !callbackUrl) {
        throw new Error('[MPESA] MPESA_SHORTCODE / MPESA_CALLBACK_URL are not configured.');
    }

    const accessToken = await getAccessToken();
    const timestamp = generateDarajaTimestamp();
    const password = await generateStkPassword(timestamp);

    // Reserve the payment row BEFORE contacting Daraja. If the database is
    // unavailable we must not send an STK prompt, otherwise the customer can
    // pay against a prompt the application has no record of. The local
    // reference is replaced by Daraja's CheckoutRequestID immediately after
    // the prompt is accepted.
    const tentativeReference = 'STK-' + crypto.randomUUID();
    let transactionId;
    try {
        const inserted = serviceId
            ? await query(
                `INSERT INTO transactions (provider, reference_id, phone, amount, status, plan_id, service_id, billing_invoice_id)
                 VALUES ('MPESA_DARAJA', $1, $2, $3, 'PENDING', $4, $5, $6) RETURNING id`,
                [tentativeReference, phone, amount, planId, serviceId, invoiceId]
            )
            : await query(
                `INSERT INTO transactions (provider, reference_id, phone, amount, status, plan_id)
                 VALUES ('MPESA_DARAJA', $1, $2, $3, 'PENDING', $4) RETURNING id`,
                [tentativeReference, phone, amount, planId]
            );
        transactionId = inserted.rows[0].id;
    } catch (err) {
        logger.error({ err }, '[MPESA] Could not reserve payment row; refusing to send STK push');
        throw new Error('Could not start the payment. Please try again shortly.');
    }

    const requestBody = {
        BusinessShortCode: shortcode,
        Password: password,
        Timestamp: timestamp,
        TransactionType: 'CustomerPayBillOnline',
        Amount: Math.round(Number(amount)),
        PartyA: phone,
        PartyB: shortcode,
        PhoneNumber: phone,
        CallBackURL: callbackUrl,
        AccountReference: serviceId ? billingAccount.slice(0,12) : 'HOTSPOT-ACCESS',
        TransactionDesc: serviceId ? 'PPPoE subscription' : 'WiFi Hotspot Access',
    };

    let response;
    try {
        response = await axios.post(`${baseUrl}/mpesa/stkpush/v1/processrequest`, requestBody, {
            headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
            },
            timeout: 15000,
        });
    } catch (err) {
        const darajaError = err.response?.data;
        logger.error({ darajaError }, '[MPESA] STK push request failed');
        await query(`UPDATE transactions SET status = 'FAILED' WHERE id = $1 AND status = 'PENDING'`, [transactionId])
            .catch((dbErr) => logger.error({ err: dbErr, transactionId }, '[MPESA] Could not mark rejected STK row FAILED'));
        throw new Error(
            darajaError?.errorMessage || 'Failed to reach M-Pesa. Please try again shortly.'
        );
    }

    const { CheckoutRequestID, MerchantRequestID, ResponseCode, ResponseDescription } = response.data;

    if (String(ResponseCode) !== '0' || !CheckoutRequestID) {
        await query(`UPDATE transactions SET status = 'FAILED' WHERE id = $1 AND status = 'PENDING'`, [transactionId])
            .catch((dbErr) => logger.error({ err: dbErr, transactionId }, '[MPESA] Could not mark rejected STK row FAILED'));
        throw new Error(ResponseDescription || 'M-Pesa rejected the STK push request.');
    }

    // Bind the provider reference the webhook matches on. Retry a couple of
    // times because a transient failure here would make a genuinely paid
    // prompt unmatchable.
    let bound = false;
    let bindError = null;
    for (let attempt = 0; attempt < 3 && !bound; attempt += 1) {
        try {
            await query(`UPDATE transactions SET reference_id = $1 WHERE id = $2 AND status = 'PENDING'`, [CheckoutRequestID, transactionId]);
            bound = true;
        } catch (err) {
            bindError = err;
        }
    }
    if (!bound) {
        logger.error({ err: bindError, transactionId, CheckoutRequestID },
            '[MPESA] STK prompt accepted but the local reference could not be updated');
        throw new Error(`Payment prompt was sent but could not be recorded. Contact support with reference ${CheckoutRequestID}.`);
    }

    logger.info(`[MPESA] STK push initiated. CheckoutRequestID=${CheckoutRequestID}, phone=${phone}, amount=${amount}`);

    return { checkoutRequestId: CheckoutRequestID, merchantRequestId: MerchantRequestID };
}

async function queryStkStatus(checkoutRequestId) {
    if (typeof checkoutRequestId !== 'string' || !checkoutRequestId || checkoutRequestId.length > 100) throw new Error('Invalid checkout reference.');
    const timestamp = generateDarajaTimestamp();
    try {
        const mpesa = await gateway('mpesa');
        const password = await generateStkPassword(timestamp);
        const token = await getAccessToken();
        const response = await axios.post(`${mpesa.baseUrl}/mpesa/stkpushquery/v1/query`, {
            BusinessShortCode: mpesa.shortcode, Password: password,
            Timestamp: timestamp, CheckoutRequestID: checkoutRequestId,
        }, { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, timeout: 15000 });
        const data = response.data;
        if (!data || data.CheckoutRequestID !== checkoutRequestId ||
            !['string', 'number'].includes(typeof data.ResultCode) || !/^\d+$/.test(String(data.ResultCode))) {
            throw new Error('Unusable provider response.');
        }
        // Whitelist evidence; never persist OAuth tokens or signed query credentials.
        return { checkout_reference: data.CheckoutRequestID, result_code: String(data.ResultCode),
            result_description: typeof data.ResultDesc === 'string' ? data.ResultDesc.slice(0, 500) : '' };
    } catch (_err) {
        throw new Error('M-Pesa status query failed or returned incomplete evidence.');
    }
}
module.exports = { initiateStkPush, getAccessToken, queryStkStatus };

