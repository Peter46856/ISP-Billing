'use strict';

/**
 * services/creditNotes.js
 *
 * Approved reductions of an issued invoice are appended as immutable credit
 * notes. The invoice, its receipts and its allocations are never edited; the
 * invoice balance view subtracts the credits. A credit cannot exceed the
 * current outstanding balance. Positive adjustments are issued as a new
 * invoice instead of mutating an existing one.
 */

const crypto = require('crypto');
const { query, withTransaction } = require('../db');
const logger = require('../utils/logger');

const CATEGORIES = ['GOODWILL', 'DISCOUNT', 'CORRECTION', 'WRITE_OFF'];
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const key = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,100}$/.test(value);
const amountValid = value => typeof value === 'string' && /^[1-9][0-9]{0,11}$/.test(value);
const reasonValid = value => typeof value === 'string' && value.trim().length >= 10 && value.length <= 1000;
const problem = (message, status = 409) => Object.assign(new Error(message), { status });

function validate(invoiceId, body) {
    const { request_key, category, amount_minor, reason } = body || {};
    if (!key(request_key)) throw problem('Provide a request_key of 1-100 allowed characters.', 400);
    if (!CATEGORIES.includes(category)) throw problem('Choose a valid credit category.', 400);
    if (!amountValid(amount_minor)) throw problem('Amount must be a positive whole number in KES minor units.', 400);
    if (!reasonValid(reason)) throw problem('Provide a reason of 10-1000 characters.', 400);
    const normalizedReason = reason.trim();
    const request_hash = crypto.createHash('sha256')
        .update(JSON.stringify([invoiceId.toLowerCase(), category, amount_minor, normalizedReason]))
        .digest('hex');
    return { request_key, category, amount_minor, reason: normalizedReason, request_hash };
}

async function audit(client, actor, ip, id, details) {
    await client.query(`INSERT INTO admin_audit_log (admin_username, action, resource_type, resource_id, details_json, ip_address)
        VALUES ($1,'ISSUE_CREDIT_NOTE','billing',$2,$3,$4)`, [actor, id, JSON.stringify(details), ip]);
}

async function issueCreditNote(invoiceId, body, actor, ip) {
    if (!uuid(invoiceId)) throw problem('Invalid invoice ID.', 400);
    const input = validate(invoiceId, body);
    const result = await withTransaction(async client => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['credit-note:' + input.request_key]);
        const prior = await client.query('SELECT * FROM billing_credit_notes WHERE request_key = $1', [input.request_key]);
        if (prior.rowCount) {
            const row = prior.rows[0];
            if (row.request_hash !== input.request_hash) throw problem('Credit note key was already used with different details.');
            return { creditNote: row, replayed: true };
        }
        // Locking the invoice serialises concurrent credits against payments.
        const invoice = await client.query(`SELECT id, subscriber_id, service_id, invoice_number
            FROM billing_invoices WHERE id = $1 FOR UPDATE`, [invoiceId]);
        if (!invoice.rowCount) throw problem('Invoice not found.', 404);
        const balance = (await client.query('SELECT outstanding_minor FROM billing_invoice_balances WHERE id = $1', [invoiceId])).rows[0];
        if (BigInt(input.amount_minor) > BigInt(balance.outstanding_minor)) {
            throw problem('A credit note cannot exceed the invoice outstanding balance.');
        }
        const row = invoice.rows[0];
        const created = await client.query(`INSERT INTO billing_credit_notes
            (subscriber_id, service_id, invoice_id, request_key, request_hash, category, amount_minor, reason)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [row.subscriber_id, row.service_id, row.id, input.request_key, input.request_hash,
            input.category, input.amount_minor, input.reason]);
        await audit(client, actor, ip, created.rows[0].id, {
            invoice_id: row.id, invoice_number: String(row.invoice_number), subscriber_id: row.subscriber_id,
            category: input.category, amount_minor: input.amount_minor, reason: input.reason,
        });
        return { creditNote: created.rows[0], replayed: false, service_id: row.service_id };
    });
    if (!result.replayed && result.service_id) {
        try {
            await require('./serviceBilling').reconcileAccess(result.service_id);
        } catch (err) {
            logger.warn({ service_id: result.service_id, err }, '[CREDIT NOTE] Access re-evaluation failed; the billing worker will retry.');
        }
    }
    return result;
}

function page(value, fallback, max) {
    const parsed = Number(value === undefined ? fallback : value);
    return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= max ? parsed : null;
}

async function listForInvoice(invoiceId, options = {}) {
    if (!uuid(invoiceId)) throw problem('Invalid invoice ID.', 400);
    const limit = page(options.limit, 50, 200), offset = page(options.offset, 0, 1000000);
    if (limit === null || offset === null || limit === 0) throw problem('Invalid pagination.', 400);
    return query(`SELECT c.*, i.invoice_number FROM billing_credit_notes c
        JOIN billing_invoices i ON i.id = c.invoice_id
        WHERE c.invoice_id = $1 ORDER BY c.created_at DESC, c.id DESC LIMIT $2 OFFSET $3`, [invoiceId, limit, offset]);
}

async function listForSubscriber(subscriberId, options = {}) {
    if (!uuid(subscriberId)) throw problem('Invalid subscriber ID.', 400);
    const limit = page(options.limit, 50, 200), offset = page(options.offset, 0, 1000000);
    if (limit === null || offset === null || limit === 0) throw problem('Invalid pagination.', 400);
    return query(`SELECT c.*, i.invoice_number FROM billing_credit_notes c
        JOIN billing_invoices i ON i.id = c.invoice_id
        WHERE c.subscriber_id = $1 ORDER BY c.created_at DESC, c.id DESC LIMIT $2 OFFSET $3`, [subscriberId, limit, offset]);
}

module.exports = { CATEGORIES, issueCreditNote, listForInvoice, listForSubscriber };
