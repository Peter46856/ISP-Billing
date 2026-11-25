'use strict';
const crypto = require('crypto');
const { withTransaction } = require('../db');
const { queueIssuedInvoice } = require('./subscriberNotifications');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function problem(message, status) { return Object.assign(new Error(message), { status }); }
function date(value) {
    return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
        Number(value.slice(0, 4)) >= 2000 && Number(value.slice(0, 4)) <= 9999 &&
        Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}
function normalizeItems(value, subtotal_minor) {
    if (value === undefined || value === null) return null;
    if (!Array.isArray(value) || value.length < 1 || value.length > 100) {
        throw problem('Provide 1-100 immutable invoice line items or omit items for a single charge.', 400);
    }
    let sum = 0n;
    const items = value.map((item, index) => {
        const description = item?.description;
        const quantity = item?.quantity;
        const unit_price_minor = item?.unit_price_minor;
        if (typeof description !== 'string' || !description.trim() || description.length > 500 ||
            !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10000 ||
            typeof unit_price_minor !== 'string' || !/^(0|[1-9][0-9]{0,11})$/.test(unit_price_minor)) {
            throw problem(`Line item ${index + 1} needs a description, positive quantity and unit_price_minor string.`, 400);
        }
        const total = BigInt(quantity) * BigInt(unit_price_minor);
        if (total > 999999999999n) throw problem(`Line item ${index + 1} is outside the supported amount range.`, 400);
        sum += total;
        return { description: description.trim(), quantity, unit_price_minor, total_minor: total.toString() };
    });
    if (sum !== BigInt(subtotal_minor)) throw problem('Line item totals must equal subtotal_minor.', 400);
    return items;
}
function normalize(body) {
    const { service_id, request_key, description, period_start, period_end, due_date, subtotal_minor, tax_bps } = body || {};
    if (typeof service_id !== 'string' || !uuid.test(service_id) || typeof request_key !== 'string' || !/^[A-Za-z0-9._:-]{1,100}$/.test(request_key) ||
        typeof description !== 'string' || !description.trim() || description.length > 500 ||
        !date(period_start) || !date(period_end) || period_end <= period_start || !date(due_date) ||
        typeof subtotal_minor !== 'string' || !/^[1-9][0-9]{0,11}$/.test(subtotal_minor) ||
        !Number.isInteger(tax_bps) || tax_bps < 0 || tax_bps > 10000) {
        throw problem('Provide valid service_id, request_key, description, dates, subtotal_minor string and explicit tax_bps (0-10000).', 400);
    }
    const items = normalizeItems(body?.items, subtotal_minor);
    // Omit the key entirely for a single-charge invoice so its request hash
    // remains identical to invoices issued before itemisation existed.
    return {
        service_id: service_id.toLowerCase(), request_key, description: description.trim(),
        period_start, period_end, due_date, subtotal_minor, tax_bps,
        ...(items ? { items } : {}),
    };
}
async function insertInvoice(client, input, actor, ip) {
    const hash = crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const tax = (BigInt(input.subtotal_minor) * BigInt(input.tax_bps) + 5000n) / 10000n;
    // Serialize retries before checking identity, even when they name different services.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['invoice:' + input.request_key]);
    const prior = await client.query('SELECT * FROM billing_invoices WHERE request_key = $1', [input.request_key]);
    if (prior.rowCount) {
        if (prior.rows[0].request_hash !== hash) throw problem('Request key was already used with different invoice details.', 409);
        return { invoice: prior.rows[0], replayed: true };
    }
    const service = await client.query('SELECT id, subscriber_id FROM subscriber_services WHERE id = $1 FOR UPDATE', [input.service_id]);
    if (!service.rowCount) throw problem('Service not found.', 404);
    const overlap = await client.query(`SELECT id FROM billing_invoices WHERE service_id = $1
        AND period_start < $3::date AND period_end > $2::date LIMIT 1`, [input.service_id, input.period_start, input.period_end]);
    if (overlap.rowCount) throw problem('An invoice already covers some or all of this service period.', 409);
    const result = await client.query(`INSERT INTO billing_invoices
        (subscriber_id, service_id, request_key, request_hash, description, period_start, period_end, due_date, subtotal_minor, tax_bps, tax_minor, total_minor)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
    [service.rows[0].subscriber_id, input.service_id, input.request_key, hash, input.description,
        input.period_start, input.period_end, input.due_date, input.subtotal_minor, input.tax_bps, tax.toString(), (BigInt(input.subtotal_minor) + tax).toString()]);
    const invoice = result.rows[0];
    if (input.items) {
        for (let index = 0; index < input.items.length; index += 1) {
            const line = input.items[index];
            await client.query(`INSERT INTO billing_invoice_items
                    (invoice_id, line_no, description, quantity, unit_price_minor, total_minor)
                VALUES ($1,$2,$3,$4,$5,$6)`,
            [invoice.id, index + 1, line.description, line.quantity, line.unit_price_minor, line.total_minor]);
        }
    }
    await client.query(`INSERT INTO admin_audit_log (admin_username, action, resource_type, resource_id, details_json, ip_address)
        VALUES ($1, 'ISSUE_INVOICE', 'billing_invoices', $2, $3, $4)`,
    [actor, invoice.id, JSON.stringify({ service_id: input.service_id, request_key: input.request_key, total_minor: invoice.total_minor, items: input.items?.length || 0 }), ip]);
    // Queue the subscriber message in the same transaction as the invoice so
    // the request key deduplicates both. The service returns null when this
    // ISP has no active SMS gateway, so no backlog is created while SMS is off.
    await queueIssuedInvoice(client, invoice);
    return { invoice, replayed: false };
}
async function issueInvoice(body, actor, ip) {
    const input = normalize(body);
    return withTransaction(client => insertInvoice(client, input, actor, ip));
}
// Used by subscriber onboarding so the first invoice commits with the service.
async function issueInvoiceWithClient(client, body, actor, ip) {
    return insertInvoice(client, normalize(body), actor, ip);
}
module.exports = { issueInvoice, issueInvoiceWithClient, normalize };
