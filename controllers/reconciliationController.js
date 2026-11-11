'use strict';
const { query, withTransaction } = require('../db');
const { importSettlement } = require('../services/settlementReconciliation');
const { queryStkStatus } = require('../services/mpesaService');
const logger = require('../utils/logger');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function fail(res, err) {
    logger.error({ err }, '[RECONCILIATION] Operation failed');
    return res.status(err.status || 500).json({ error: err.status ? err.message : 'Reconciliation operation failed.' });
}
async function resolvePaymentEvent(req, res) {
    const { action, reason } = req.body || {};
    if (!uuid.test(req.params.id) || !['RETRY', 'DISMISS'].includes(action) || typeof reason !== 'string' || reason.trim().length < 10 || reason.length > 1000) {
        return res.status(400).json({ error: 'Provide a valid event ID, RETRY or DISMISS action, and a reason of 10-1000 characters.' });
    }
    try {
        const event = await withTransaction(async client => {
            const result = await client.query('SELECT id, status, attempts, last_error FROM payment_events WHERE id = $1 FOR UPDATE', [req.params.id]);
            if (!result.rowCount) throw Object.assign(new Error('Payment event not found.'), { status: 404 });
            const before = result.rows[0];
            if (before.status !== 'REVIEW') throw Object.assign(new Error('Only REVIEW events can be resolved.'), { status: 409 });
            const next = action === 'RETRY' ? 'PENDING' : 'DISMISSED';
            const updated = await client.query(`UPDATE payment_events SET status = $1,
                attempts = CASE WHEN $1 = 'PENDING' THEN 0 ELSE attempts END,
                next_attempt_at = NOW() WHERE id = $2 RETURNING id, status, attempts`, [next, before.id]);
            // Failure to audit rolls back the disposition; never use the best-effort audit helper here.
            await client.query(`INSERT INTO admin_audit_log (admin_username, action, resource_type, resource_id, details_json, ip_address)
                VALUES ($1, $2, 'payment_events', $3, $4, $5)`,
            [req.admin.sub, 'PAYMENT_EVENT_' + action, before.id, JSON.stringify({ reason: reason.trim(), before, status: next }), req.ip]);
            return updated.rows[0];
        });
        return res.json({ event });
    } catch (err) { return fail(res, err); }
}
async function createSettlementImport(req, res) {
    try {
        const result = await importSettlement(req.body, req.admin.sub, req.ip);
        return res.status(result.duplicate ? 200 : 201).json({ import: result });
    } catch (err) { return fail(res, err); }
}
async function listSettlementEntries(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid import ID.' });
    try {
        const result = await query(`SELECT id, receipt_reference, checkout_reference, amount, currency,
            transaction_id, outcome, created_at FROM settlement_entries WHERE import_id = $1 ORDER BY receipt_reference LIMIT 500`, [req.params.id]);
        return res.json({ entries: result.rows });
    } catch (err) { return fail(res, err); }
}
async function checkMpesaStatus(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid transaction ID.' });
    try {
        const claim = await withTransaction(async client => {
            const result = await client.query('SELECT id, provider, reference_id FROM transactions WHERE id = $1 FOR UPDATE', [req.params.id]);
            if (!result.rowCount) throw Object.assign(new Error('Transaction not found.'), { status: 404 });
            const tx = result.rows[0];
            if (tx.provider !== 'MPESA_DARAJA' || !tx.reference_id) throw Object.assign(new Error('A Daraja checkout reference is required.'), { status: 409 });
            const recent = await client.query(`SELECT id FROM payment_status_checks WHERE transaction_id = $1
                AND created_at > NOW() - interval '60 seconds' LIMIT 1`, [tx.id]);
            if (recent.rowCount) throw Object.assign(new Error('Wait 60 seconds between checks for this payment.'), { status: 429 });
            const inserted = await client.query('INSERT INTO payment_status_checks (transaction_id, requested_by) VALUES ($1, $2) RETURNING id', [tx.id, req.admin.sub]);
            await client.query(`INSERT INTO admin_audit_log (admin_username, action, resource_type, resource_id, details_json, ip_address)
                VALUES ($1, 'REQUEST_MPESA_STATUS', 'payment_status_checks', $2, $3, $4)`, [req.admin.sub, inserted.rows[0].id, JSON.stringify({ transaction_id: tx.id }), req.ip]);
            return { id: inserted.rows[0].id, reference: tx.reference_id };
        });
        let evidence;
        let status = 'OBSERVED';
        try { evidence = await queryStkStatus(claim.reference); }
        catch (_err) { status = 'ERROR'; evidence = { error: 'Provider query failed; retry after the cooldown.' }; }
        await withTransaction(async client => {
            await client.query(`UPDATE payment_status_checks SET status = $1, evidence = $2, completed_at = NOW() WHERE id = $3`, [status, JSON.stringify(evidence), claim.id]);
            await client.query(`INSERT INTO admin_audit_log (admin_username, action, resource_type, resource_id, details_json, ip_address)
                VALUES ($1, 'RECORD_MPESA_STATUS', 'payment_status_checks', $2, $3, $4)`, [req.admin.sub, claim.id, JSON.stringify({ status }), req.ip]);
        });
        return res.status(status === 'OBSERVED' ? 200 : 502).json({ check: { id: claim.id, status, evidence }, settlement_changed: false });
    } catch (err) { return fail(res, err); }
}
async function listStatusChecks(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid transaction ID.' });
    try {
        const result = await query(`SELECT id, status, evidence, requested_by, created_at, completed_at
            FROM payment_status_checks WHERE transaction_id = $1 ORDER BY created_at DESC LIMIT 100`, [req.params.id]);
        return res.json({ checks: result.rows });
    } catch (err) { return fail(res, err); }
}
module.exports = { checkMpesaStatus, listStatusChecks, resolvePaymentEvent, createSettlementImport, listSettlementEntries };
