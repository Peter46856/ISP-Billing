'use strict';
const { withTransaction } = require('../db');
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const key = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,100}$/.test(value);
const amount = value => typeof value === 'string' && /^[1-9][0-9]{0,11}$/.test(value);
const reasonValid = value => typeof value === 'string' && value.trim().length >= 10 && value.length <= 1000;
function problem(message, status = 409) { return Object.assign(new Error(message), { status }); }
async function audit(client, actor, ip, action, id, details) {
    await client.query(`INSERT INTO admin_audit_log (admin_username, action, resource_type, resource_id, details_json, ip_address)
        VALUES ($1,$2,'billing',$3,$4,$5)`, [actor, action, id, JSON.stringify(details), ip]);
}
async function recordReceipt(body, actor, ip) {
    const { subscriber_id, source, external_reference, transaction_id = null, amount_minor, reason } = body || {};
    const payment_method = body?.payment_method === undefined || body?.payment_method === null || body?.payment_method === ''
        ? (source === 'CASH_MANUAL' ? 'CASH' : 'MOBILE_MONEY')
        : String(body.payment_method).trim();
    const received_by = body?.received_by === undefined || body?.received_by === null || body?.received_by === ''
        ? (actor || 'SYSTEM')
        : String(body.received_by).trim();
    if (!uuid(subscriber_id) || !['CASH_MANUAL', 'TRANSACTION'].includes(source) || !key(external_reference) || !reasonValid(reason) ||
        payment_method.length < 1 || payment_method.length > 40 || received_by.length < 1 || received_by.length > 100 ||
        (source === 'CASH_MANUAL' ? transaction_id !== null || !amount(amount_minor) : !uuid(transaction_id) || amount_minor !== undefined)) {
        throw problem('Provide subscriber_id, source, external_reference and reason; cash requires amount_minor string, transaction receipts require transaction_id and derive the amount. Payment method and received_by must be valid labels.', 400);
    }
    return withTransaction(async client => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['receipt:' + source + ':' + external_reference]);
        const prior = await client.query('SELECT * FROM billing_receipts WHERE source = $1 AND external_reference = $2', [source, external_reference]);
        if (prior.rowCount) {
            const row = prior.rows[0];
            if (row.subscriber_id !== subscriber_id.toLowerCase() || row.transaction_id !== (transaction_id && transaction_id.toLowerCase()) ||
                row.reason !== reason.trim() || row.payment_method !== payment_method || row.received_by !== received_by ||
                (source === 'CASH_MANUAL' && row.amount_minor !== amount_minor)) throw problem('Receipt reference was already used with different details.');
            return { receipt: row, replayed: true };
        }
        const subscriber = await client.query('SELECT id FROM subscribers WHERE id = $1 FOR SHARE', [subscriber_id]);
        if (!subscriber.rowCount) throw problem('Subscriber not found.', 404);
        let minor = amount_minor;
        if (source === 'TRANSACTION') {
            const tx = await client.query('SELECT id, status, amount, reference_id FROM transactions WHERE id = $1 FOR UPDATE', [transaction_id]);
            if (!tx.rowCount) throw problem('Transaction not found.', 404);
            if (tx.rows[0].status !== 'SUCCESS') throw problem('Only successful transactions can fund a receipt.');
            if (tx.rows[0].reference_id !== external_reference) throw problem('Reference must equal the transaction checkout reference.');
            const voucher = await client.query('SELECT id FROM hotspot_users WHERE transaction_id = $1 LIMIT 1', [transaction_id]);
            if (voucher.rowCount) throw problem('This payment already funds a Hotspot voucher.');
            const parts = tx.rows[0].amount.split('.');
            minor = (BigInt(parts[0]) * 100n + BigInt((parts[1] || '').padEnd(2, '0'))).toString();
            if (!amount(minor)) throw problem('Transaction amount is outside receipt limits.');
        }
        const result = await client.query(`INSERT INTO billing_receipts
                (subscriber_id, source, external_reference, transaction_id, amount_minor, reason, payment_method, received_by)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [subscriber_id, source, external_reference, transaction_id, minor, reason.trim(), payment_method, received_by]);
        await audit(client, actor, ip, 'RECORD_BILLING_RECEIPT', result.rows[0].id,
            { source, external_reference, subscriber_id, amount_minor: minor, reason: reason.trim(), payment_method, received_by });
        return { receipt: result.rows[0], replayed: false };
    });
}
async function allocatePayment(body, actor, ip) {
    const { receipt_id, invoice_id, request_key, amount_minor, reason } = body || {};
    if (!uuid(receipt_id) || !uuid(invoice_id) || !key(request_key) || !amount(amount_minor) || !reasonValid(reason)) throw problem('Provide receipt_id, invoice_id, request_key, positive amount_minor string and reason (10-1000 characters).', 400);
    const { service_id, ...result } = await withTransaction(async client => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['allocation:' + request_key]);
        const prior = await client.query('SELECT * FROM billing_allocations WHERE request_key = $1', [request_key]);
        if (prior.rowCount) {
            const row = prior.rows[0];
            if (row.receipt_id !== receipt_id.toLowerCase() || row.invoice_id !== invoice_id.toLowerCase() || row.amount_minor !== amount_minor || row.reason !== reason.trim()) throw problem('Allocation key was already used with different details.');
            return { allocation: row, replayed: true };
        }
        // Every writer takes the receipt lock before the invoice lock.
        const receipt = await client.query('SELECT * FROM billing_receipts WHERE id = $1 FOR UPDATE', [receipt_id]);
        if (!receipt.rowCount) throw problem('Receipt not found.', 404);
        const invoice = await client.query('SELECT id, service_id FROM billing_invoices WHERE id = $1 FOR UPDATE', [invoice_id]);
        if (!invoice.rowCount) throw problem('Invoice not found.', 404);
        if (receipt.rows[0].subscriber_id !== invoice.rows[0].subscriber_id) throw problem('Receipt and invoice must belong to the same subscriber.');
        const balances = await client.query(`SELECT r.unallocated_minor, i.outstanding_minor FROM billing_receipt_balances r
            CROSS JOIN billing_invoice_balances i WHERE r.id = $1 AND i.id = $2`, [receipt_id, invoice_id]);
        const balance = balances.rows[0];
        if (BigInt(amount_minor) > BigInt(balance.unallocated_minor)) throw problem('Allocation exceeds available receipt funds.');
        if (BigInt(amount_minor) > BigInt(balance.outstanding_minor)) throw problem('Allocation exceeds the invoice outstanding balance.');
        const allocation = await client.query(`INSERT INTO billing_allocations (receipt_id, invoice_id, request_key, amount_minor, reason)
            VALUES ($1,$2,$3,$4,$5) RETURNING *`, [receipt_id, invoice_id, request_key, amount_minor, reason.trim()]);
        // A manual allocation is the operator's decision about reversed funds;
        // automatic allocation for this receipt may resume.
        await client.query('DELETE FROM billing_receipt_auto_holds WHERE receipt_id = $1', [receipt_id]);
        await audit(client, actor, ip, 'ALLOCATE_INVOICE_PAYMENT', allocation.rows[0].id, { receipt_id, invoice_id, amount_minor, reason: reason.trim() });
        return { allocation: allocation.rows[0], replayed: false, service_id: invoice.rows[0].service_id };
    });
    // A manual allocation may settle the current period; reconnect immediately
    // instead of waiting for the next reconciliation pass.
    if (!result.replayed && service_id) await require('./accessReaction').reactToServicePayment(service_id);
    return result;
}
module.exports = { recordReceipt, allocatePayment };
