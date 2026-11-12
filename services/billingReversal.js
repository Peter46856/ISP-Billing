'use strict';

/**
 * Audited compensating entries for the invoice ledger.
 *
 * Receipts and allocations are immutable by database trigger. A correction is
 * therefore an appended `billing_reversals` row that the balance views
 * subtract, not an edit. Reversing an allocation frees the receipt funds again
 * and re-opens the invoice; automatic allocation is paused for that receipt so
 * the freed money is not immediately spent on the same invoice.
 */

const { withTransaction } = require('../db');
const logger = require('../utils/logger');

const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const key = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,100}$/.test(value);
const reasonValid = value => typeof value === 'string' && value.trim().length >= 10 && value.length <= 1000;
const problem = (message, status = 409) => Object.assign(new Error(message), { status });

function validate(body) {
    const { request_key, reason } = body || {};
    if (!key(request_key) || !reasonValid(reason)) {
        throw problem('Provide a request_key and a reason of 10-1000 characters.', 400);
    }
    return { request_key, reason: reason.trim() };
}

async function audit(client, actor, ip, action, id, details) {
    await client.query(`INSERT INTO admin_audit_log (admin_username, action, resource_type, resource_id, details_json, ip_address)
        VALUES ($1,$2,'billing',$3,$4,$5)`, [actor, action, id, JSON.stringify(details), ip]);
}

async function reverseAllocation(allocationId, body, actor, ip) {
    if (!uuid(allocationId)) throw problem('Invalid allocation ID.', 400);
    const input = validate(body);
    const { service_id, ...result } = await withTransaction(async client => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['reversal:' + input.request_key]);
        const prior = await client.query('SELECT * FROM billing_reversals WHERE request_key = $1', [input.request_key]);
        if (prior.rowCount) {
            const row = prior.rows[0];
            if (row.kind !== 'ALLOCATION' || row.allocation_id !== allocationId.toLowerCase() || row.reason !== input.reason) {
                throw problem('Reversal key was already used with different details.');
            }
            return { reversal: row, replayed: true };
        }
        const allocation = await client.query(`SELECT a.id, a.receipt_id, a.invoice_id, a.amount_minor, i.service_id
            FROM billing_allocations a JOIN billing_invoices i ON i.id = a.invoice_id WHERE a.id = $1`, [allocationId]);
        if (!allocation.rowCount) throw problem('Allocation not found.', 404);
        const row = allocation.rows[0];
        // Same lock order as allocation writers: receipt first, then invoice.
        const receipt = await client.query('SELECT id FROM billing_receipts WHERE id = $1 FOR UPDATE', [row.receipt_id]);
        if (!receipt.rowCount) throw problem('Receipt not found.', 404);
        await client.query('SELECT id FROM billing_invoices WHERE id = $1 FOR UPDATE', [row.invoice_id]);
        const existing = await client.query('SELECT id FROM billing_reversals WHERE allocation_id = $1', [allocationId]);
        if (existing.rowCount) throw problem('This allocation has already been reversed.');
        const reversal = await client.query(`INSERT INTO billing_reversals (kind, allocation_id, receipt_id, invoice_id, request_key, amount_minor, reason)
            VALUES ('ALLOCATION',$1,$2,$3,$4,$5,$6) RETURNING *`,
        [allocationId, row.receipt_id, row.invoice_id, input.request_key, row.amount_minor, input.reason]);
        await client.query(`INSERT INTO billing_receipt_auto_holds (receipt_id, reason) VALUES ($1, $2)
            ON CONFLICT (receipt_id) DO NOTHING`, [row.receipt_id, 'Allocation reversed; automatic allocation paused until an operator allocates again.']);
        await audit(client, actor, ip, 'REVERSE_INVOICE_ALLOCATION', reversal.rows[0].id,
            { allocation_id: allocationId, invoice_id: row.invoice_id, receipt_id: row.receipt_id, amount_minor: row.amount_minor, reason: input.reason });
        return { reversal: reversal.rows[0], replayed: false, service_id: row.service_id };
    });
    // The invoice may no longer be paid, so access must be re-evaluated now
    // rather than waiting for the next billing pass. The ledger change is
    // already committed; a failure here is retried by the worker.
    if (!result.replayed && service_id) {
        try {
            await require('./serviceBilling').reconcileAccess(service_id);
        } catch (err) {
            logger.warn({ service_id, err }, '[REVERSAL] Access re-evaluation failed; the billing worker will retry.');
        }
    }
    return result;
}

async function reverseReceipt(receiptId, body, actor, ip) {
    if (!uuid(receiptId)) throw problem('Invalid receipt ID.', 400);
    const input = validate(body);
    return withTransaction(async client => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['reversal:' + input.request_key]);
        const prior = await client.query('SELECT * FROM billing_reversals WHERE request_key = $1', [input.request_key]);
        if (prior.rowCount) {
            const row = prior.rows[0];
            if (row.kind !== 'RECEIPT' || row.receipt_id !== receiptId.toLowerCase() || row.reason !== input.reason) {
                throw problem('Reversal key was already used with different details.');
            }
            return { reversal: row, replayed: true };
        }
        const receipt = await client.query('SELECT id, amount_minor FROM billing_receipts WHERE id = $1 FOR UPDATE', [receiptId]);
        if (!receipt.rowCount) throw problem('Receipt not found.', 404);
        const existing = await client.query('SELECT id FROM billing_reversals WHERE receipt_id = $1 AND kind = $2', [receiptId, 'RECEIPT']);
        if (existing.rowCount) throw problem('This receipt has already been reversed.');
        const balance = (await client.query('SELECT allocated_minor, unallocated_minor FROM billing_receipt_balances WHERE id = $1', [receiptId])).rows[0];
        if (BigInt(balance.allocated_minor) > 0n) throw problem('Reverse this receipt\'s payment allocations before reversing the receipt itself.');
        const reversal = await client.query(`INSERT INTO billing_reversals (kind, receipt_id, request_key, amount_minor, reason)
            VALUES ('RECEIPT',$1,$2,$3,$4) RETURNING *`, [receiptId, input.request_key, receipt.rows[0].amount_minor, input.reason]);
        await audit(client, actor, ip, 'REVERSE_BILLING_RECEIPT', reversal.rows[0].id,
            { receipt_id: receiptId, amount_minor: receipt.rows[0].amount_minor, reason: input.reason });
        return { reversal: reversal.rows[0], replayed: false };
    });
}

module.exports = { reverseAllocation, reverseReceipt };
