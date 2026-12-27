'use strict';

/**
 * controllers/publicController.js
 *
 * These three endpoints were entirely absent from the previous revision,
 * meaning login.html (Part 4) had nothing to actually call:
 *   GET  /api/packages                       - active pricing plans
 *   POST /api/payments/initiate               - triggers STK push / aggregator charge
 *   GET  /api/status/:checkoutRequestId        - polled by the portal until SUCCESS/FAILED
 */

const { query } = require('../db');
const { normalizeKenyanPhone } = require('../utils/phoneNormalizer');
const { initiateStkPush } = require('../services/mpesaService');
const { initiateAggregatorCharge } = require('../services/aggregatorService');
const { decryptSecret } = require('../utils/crypto');
const logger = require('../utils/logger');

/**
 * GET /api/packages
 * Public, unauthenticated. Returns only active plans, and only the
 * fields the portal needs — never internal fields.
 */
async function listPackages(req, res) {
    try {
        const result = await query(
            `SELECT id, plan_name, price_kes, speed_limit_up_down, session_duration_mins, data_cap_bytes
             FROM pricing_plans
             WHERE is_active = TRUE AND plan_type = 'HOTSPOT'
             ORDER BY price_kes ASC`
        );

        return res.status(200).json({ packages: result.rows });
    } catch (err) {
        logger.error({ err }, '[PUBLIC API] Failed to list packages');
        return res.status(500).json({ error: 'Could not load packages. Please try again shortly.' });
    }
}

/**
 * POST /api/payments/initiate
 * Body: { plan_id: number, phone: string, provider?: 'mpesa' | 'airtel' }
 * Triggers an STK push (M-Pesa) or aggregator charge (Airtel/card) and
 * returns a checkout_request_id the portal polls against.
 */
async function initiatePayment(req, res) {
    try {
        const { plan_id: planIdRaw, phone: rawPhone, provider } = req.body || {};

        const planId = Number(planIdRaw);
        if (!Number.isInteger(planId) || planId <= 0) {
            return res.status(400).json({ error: 'A valid plan_id is required.' });
        }

        let phone;
        try {
            phone = normalizeKenyanPhone(rawPhone);
        } catch (phoneErr) {
            return res.status(400).json({ error: phoneErr.message });
        }

        const planResult = await query(
            `SELECT id, plan_name, price_kes FROM pricing_plans WHERE id = $1 AND is_active = TRUE AND plan_type = 'HOTSPOT' LIMIT 1`,
            [planId]
        );

        if (planResult.rowCount === 0) {
            return res.status(404).json({ error: 'Selected package is not available.' });
        }

        const plan = planResult.rows[0];
        const useAggregator = provider === 'airtel' || provider === 'card';

        let checkoutRequestId;
        if (useAggregator) {
            const { reference } = await initiateAggregatorCharge({ planId: plan.id, amount: plan.price_kes, phone });
            checkoutRequestId = reference;
        } else {
            const result = await initiateStkPush({ planId: plan.id, amount: plan.price_kes, phone });
            checkoutRequestId = result.checkoutRequestId;
        }

        return res.status(200).json({ checkout_request_id: checkoutRequestId });
    } catch (err) {
        logger.error({ err }, '[PUBLIC API] Payment initiation failed');
        return res.status(502).json({ error: err.message || 'Failed to initiate payment. Please try again.' });
    }
}

/**
 * GET /api/status/:checkoutRequestId
 * Polled every ~3s by the portal. Returns transaction status, and on
 * SUCCESS, the one-time voucher username/password so the portal can
 * submit the native MikroTik login form.
 *
 * The plaintext password is decrypted here, on demand, and only
 * returned within a short grace window after issuance
 * (credentials_delivered_at) to avoid indefinite plaintext exposure to
 * anyone who might intercept or replay a poll request.
 */
const CREDENTIALS_GRACE_WINDOW_MINUTES = 10;

async function getTransactionStatus(req, res) {
    try {
        const { checkoutRequestId } = req.params;

        if (!checkoutRequestId) {
            return res.status(400).json({ error: 'checkoutRequestId is required.' });
        }

        const txResult = await query(
            `SELECT id, status FROM transactions WHERE reference_id = $1 LIMIT 1`,
            [checkoutRequestId]
        );

        if (txResult.rowCount === 0) {
            return res.status(404).json({ error: 'Transaction not found.' });
        }

        const transaction = txResult.rows[0];

        if (transaction.status !== 'SUCCESS') {
            return res.status(200).json({ status: transaction.status });
        }

        const voucherResult = await query(
            `SELECT id, username, password, credentials_delivered_at, router_provisioned
             FROM hotspot_users WHERE transaction_id = $1 LIMIT 1`,
            [transaction.id]
        );

        if (voucherResult.rowCount === 0) {
            // Payment succeeded but voucher provisioning is still finishing
            // inside finalizeTransaction's DB transaction — tell the
            // portal to keep polling briefly rather than erroring.
            return res.status(200).json({ status: 'PENDING' });
        }

        const voucher = voucherResult.rows[0];

        if (!voucher.router_provisioned) {
            return res.status(200).json({ status: 'PENDING', payment_status: 'SUCCESS' });
        }

        const withinGraceWindow =
            voucher.credentials_delivered_at &&
            (Date.now() - new Date(voucher.credentials_delivered_at).getTime()) / 60000 < CREDENTIALS_GRACE_WINDOW_MINUTES;

        if (voucher.credentials_delivered_at && !withinGraceWindow) {
            // Credentials were already delivered once and the grace window
            // has passed — do not re-expose the plaintext password.
            return res.status(200).json({
                status: 'SUCCESS',
                username: voucher.username,
                message: 'Voucher already issued. Reconnect using your saved code, or contact support.',
            });
        }

        if (!voucher.credentials_delivered_at) {
            await query(
                `UPDATE hotspot_users SET credentials_delivered_at = NOW() WHERE id = $1`,
                [voucher.id]
            );
        }

        const plaintextPassword = decryptSecret(voucher.password);

        return res.status(200).json({
            status: 'SUCCESS',
            username: voucher.username,
            password: plaintextPassword,
        });
    } catch (err) {
        logger.error({ err }, '[PUBLIC API] Status check failed');
        return res.status(500).json({ error: 'Could not check transaction status. Please try again.' });
    }
}

module.exports = { listPackages, initiatePayment, getTransactionStatus };
