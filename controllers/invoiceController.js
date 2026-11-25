'use strict';
const { query } = require('../db');
const { recordReceipt, allocatePayment } = require('../services/paymentAllocation');
const { issueInvoice } = require('../services/invoicing');
const { reverseAllocation, reverseReceipt } = require('../services/billingReversal');
const { issueCreditNote, listForInvoice, listForSubscriber } = require('../services/creditNotes');
const logger = require('../utils/logger');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function fail(res, err) {
    logger.error({ err }, '[INVOICES] Operation failed');
    return res.status(err.status || (err.code === '23505' ? 409 : 500)).json({ error: err.status ? err.message : 'Invoice operation failed.' });
}
async function issue(req, res) {
    try {
        const result = await issueInvoice(req.body, req.admin.sub, req.ip);
        return res.status(result.replayed ? 200 : 201).json(result);
    } catch (err) { return fail(res, err); }
}
async function list(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid subscriber ID.' });
    const limit = Number(req.query.limit || 50), offset = Number(req.query.offset || 0);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0) return res.status(400).json({ error: 'Invalid pagination.' });
    try {
        const result = await query('SELECT * FROM billing_invoice_balances WHERE subscriber_id = $1 ORDER BY issued_at DESC, id DESC LIMIT $2 OFFSET $3', [req.params.id, limit, offset]);
        return res.json({ invoices: result.rows });
    } catch (err) { return fail(res, err); }
}
async function get(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid invoice ID.' });
    try {
        const result = await query('SELECT * FROM billing_invoice_balances WHERE id = $1', [req.params.id]);
        if (!result.rowCount) return res.status(404).json({ error: 'Invoice not found.' });
        const items = await query(`SELECT id, line_no, description, quantity, unit_price_minor::text, total_minor::text
            FROM billing_invoice_items WHERE invoice_id = $1 ORDER BY line_no`, [req.params.id]);
        return res.json({ invoice: result.rows[0], items: items.rows });
    } catch (err) { return fail(res, err); }
}
async function items(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid invoice ID.' });
    try {
        const result = await query(`SELECT id, line_no, description, quantity, unit_price_minor::text, total_minor::text
            FROM billing_invoice_items WHERE invoice_id = $1 ORDER BY line_no`, [req.params.id]);
        return res.json({ items: result.rows });
    } catch (err) { return fail(res, err); }
}
async function receipt(req, res) {
    try {
        const result = await recordReceipt(req.body, req.admin.sub, req.ip);
        return res.status(result.replayed ? 200 : 201).json(result);
    } catch (err) { return fail(res, err); }
}
async function allocate(req, res) {
    try {
        const result = await allocatePayment({ ...req.body, invoice_id: req.params.id }, req.admin.sub, req.ip);
        return res.status(result.replayed ? 200 : 201).json(result);
    } catch (err) { return fail(res, err); }
}
async function receipts(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid subscriber ID.' });
    const limit = Number(req.query.limit || 50), offset = Number(req.query.offset || 0);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0) return res.status(400).json({ error: 'Invalid pagination.' });
    try {
        const result = await query('SELECT * FROM billing_receipt_balances WHERE subscriber_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3', [req.params.id, limit, offset]);
        return res.json({ receipts: result.rows });
    } catch (err) { return fail(res, err); }
}
async function allocations(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid invoice ID.' });
    const limit = Number(req.query.limit || 50), offset = Number(req.query.offset || 0);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0) return res.status(400).json({ error: 'Invalid pagination.' });
    try {
        const result = await query(`SELECT a.*, rv.id AS reversal_id, rv.created_at AS reversed_at, rv.reason AS reversal_reason
            FROM billing_allocations a LEFT JOIN billing_reversals rv ON rv.allocation_id = a.id
            WHERE a.invoice_id = $1 ORDER BY a.created_at DESC, a.id DESC LIMIT $2 OFFSET $3`, [req.params.id, limit, offset]);
        return res.json({ allocations: result.rows });
    } catch (err) { return fail(res, err); }
}
async function reverseAllocationEntry(req, res) {
    try {
        const result = await reverseAllocation(req.params.id, req.body, req.admin.sub, req.ip);
        return res.status(result.replayed ? 200 : 201).json(result);
    } catch (err) { return fail(res, err); }
}
async function reverseReceiptEntry(req, res) {
    try {
        const result = await reverseReceipt(req.params.id, req.body, req.admin.sub, req.ip);
        return res.status(result.replayed ? 200 : 201).json(result);
    } catch (err) { return fail(res, err); }
}
async function issueCredit(req, res) {
    try {
        const result = await issueCreditNote(req.body.invoice_id, req.body, req.admin.sub, req.ip);
        return res.status(result.replayed ? 200 : 201).json(result);
    } catch (err) { return fail(res, err); }
}
async function invoiceCredits(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid invoice ID.' });
    try {
        const result = await listForInvoice(req.params.id, req.query);
        return res.json({ credit_notes: result.rows });
    } catch (err) { return fail(res, err); }
}
async function subscriberCredits(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid subscriber ID.' });
    try {
        const result = await listForSubscriber(req.params.id, req.query);
        return res.json({ credit_notes: result.rows });
    } catch (err) { return fail(res, err); }
}
module.exports = {
    issue, list, get, items, receipt, allocate, receipts, allocations, reverseAllocationEntry, reverseReceiptEntry,
    issueCredit, invoiceCredits, subscriberCredits,
};
