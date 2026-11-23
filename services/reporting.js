'use strict';

/**
 * services/reporting.js
 *
 * Read-only operational reporting over the immutable billing ledger.
 *
 * This service never writes to invoices, receipts, allocations or reversals.
 * Every figure is derived from the existing balance views so a report always
 * agrees with the balances an operator sees on a subscriber record. All money
 * values are returned as minor-unit strings (KES cents) to avoid floating
 * point loss in the browser.
 */

const { query } = require('../db');

const MAX_ROWS = 50000;
const MAX_RANGE_DAYS = 3660;
const DAY_MS = 86400000;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const FORMULA_PREFIX = /^[=+\-@\t\r]/;

function problem(message, status = 400) {
    return Object.assign(new Error(message), { status });
}

function isValidDate(value) {
    if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return false;
    const [year, month, day] = value.split('-').map(Number);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

function isoDay(milliseconds) {
    return new Date(milliseconds).toISOString().slice(0, 10);
}

function dayStart(iso) {
    return Date.parse(iso + 'T00:00:00.000Z');
}

function nextDayIso(iso) {
    return isoDay(dayStart(iso) + DAY_MS);
}

/**
 * Validates and bounds a report window. Dates are inclusive calendar days in
 * UTC; the upper SQL bound is the start of the following day so TIMESTAMPTZ
 * values on the last day are not cut off by their time component.
 */
function normalizeRange(input = {}, now = Date.now()) {
    if (input.from !== undefined && !isValidDate(input.from)) throw problem('The start date must be a valid YYYY-MM-DD date.');
    if (input.to !== undefined && !isValidDate(input.to)) throw problem('The end date must be a valid YYYY-MM-DD date.');
    const to = isValidDate(input.to) ? input.to : isoDay(now);
    const from = isValidDate(input.from) ? input.from : isoDay(dayStart(to) - 364 * DAY_MS);
    if (from > to) throw problem('The start date must be on or before the end date.');
    const days = (dayStart(to) - dayStart(from)) / DAY_MS + 1;
    if (days > MAX_RANGE_DAYS) throw problem(`A report window cannot exceed ${MAX_RANGE_DAYS} days.`);
    return { from, to, fromTs: isoDay(dayStart(from)) + 'T00:00:00.000Z', toTs: nextDayIso(to) + 'T00:00:00.000Z' };
}

function count(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
}

function minor(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.round(parsed) : 0;
}

function minorString(value) {
    return String(minor(value));
}

/** RFC 4180 cell with spreadsheet formula neutralisation for text values. */
function csvCell(value) {
    if (value === null || value === undefined) return '""';
    const raw = typeof value === 'string' ? value : String(value);
    const safe = typeof value === 'string' && FORMULA_PREFIX.test(raw) ? "'" + raw : raw;
    return '"' + safe.replace(/"/g, '""') + '"';
}

function toCsv(columns, rows) {
    const lines = [columns.map(column => csvCell(column.header)).join(',')];
    rows.forEach(row => lines.push(columns.map(column => csvCell(row[column.key])).join(',')));
    return lines.join('\r\n') + '\r\n';
}

const INVOICE_SUMMARY = `
    SELECT COUNT(*)::int AS invoices,
        COALESCE(SUM(total_minor), 0)::text AS invoiced_minor,
        COALESCE(SUM(paid_minor), 0)::text AS collected_minor,
        COALESCE(SUM(credited_minor), 0)::text AS credited_minor,
        COALESCE(SUM(outstanding_minor), 0)::text AS outstanding_minor,
        COUNT(*) FILTER (WHERE payment_status = 'PAID')::int AS paid_invoices,
        COUNT(*) FILTER (WHERE payment_status = 'PARTIAL')::int AS partial_invoices,
        COUNT(*) FILTER (WHERE payment_status = 'UNPAID')::int AS unpaid_invoices
    FROM billing_invoice_balances
    WHERE issued_at >= $1 AND issued_at < $2`;

const RECEIPT_SUMMARY = `
    SELECT COUNT(*)::int AS receipts,
        COALESCE(SUM(amount_minor), 0)::text AS received_minor,
        COALESCE(SUM(reversed_minor), 0)::text AS reversed_minor,
        COALESCE(SUM(unallocated_minor), 0)::text AS unallocated_minor
    FROM billing_receipt_balances
    WHERE created_at >= $1 AND created_at < $2`;

const METHOD_SUMMARY = `
    SELECT COALESCE(t.provider, r.source) AS method,
        COUNT(*)::int AS receipts,
        COALESCE(SUM(r.amount_minor), 0)::text AS total_minor
    FROM billing_receipts r
    LEFT JOIN transactions t ON t.id = r.transaction_id
    WHERE r.created_at >= $1 AND r.created_at < $2
    GROUP BY 1 ORDER BY 2 DESC, 1`;

const AGING_SUMMARY = `
    SELECT CASE
            WHEN due_date >= CURRENT_DATE THEN 'CURRENT'
            WHEN due_date >= CURRENT_DATE - INTERVAL '30 days' THEN '1-30'
            WHEN due_date >= CURRENT_DATE - INTERVAL '60 days' THEN '31-60'
            ELSE '60+'
        END AS bucket,
        COUNT(*)::int AS invoices,
        COALESCE(SUM(outstanding_minor), 0)::text AS outstanding_minor
    FROM billing_invoice_balances
    WHERE issued_at >= $1 AND issued_at < $2 AND outstanding_minor > 0
    GROUP BY 1`;

const MONTHLY_SUMMARY = `
    SELECT to_char(date_trunc('month', issued_at), 'YYYY-MM') AS month,
        COUNT(*)::int AS invoices,
        COALESCE(SUM(total_minor), 0)::text AS invoiced_minor,
        COALESCE(SUM(paid_minor), 0)::text AS collected_minor,
        COALESCE(SUM(credited_minor), 0)::text AS credited_minor
    FROM billing_invoice_balances
    WHERE issued_at >= $1 AND issued_at < $2
    GROUP BY 1 ORDER BY 1`;

const blankOr = (value, format) => value === null || value === undefined || value === '' ? '' : format(Number(value));
const MINOR_TO_KES = value => blankOr(value, number => (number / 100).toFixed(2));
const MAJOR_KES = value => blankOr(value, number => number.toFixed(2));

const EXPORTS = {
    invoices: {
        file: 'invoices',
        columns: [
            { header: 'Invoice', key: 'invoice_number' },
            { header: 'Issued (UTC)', key: 'issued_at' },
            { header: 'Due date', key: 'due_date' },
            { header: 'Subscriber reference', key: 'subscriber_reference' },
            { header: 'Subscriber', key: 'display_name' },
            { header: 'Service', key: 'service_reference' },
            { header: 'Description', key: 'description' },
            { header: 'Subtotal (KES)', key: 'subtotal_minor', format: MINOR_TO_KES },
            { header: 'Tax (KES)', key: 'tax_minor', format: MINOR_TO_KES },
            { header: 'Total (KES)', key: 'total_minor', format: MINOR_TO_KES },
            { header: 'Paid (KES)', key: 'paid_minor', format: MINOR_TO_KES },
            { header: 'Credited (KES)', key: 'credited_minor', format: MINOR_TO_KES },
            { header: 'Outstanding (KES)', key: 'outstanding_minor', format: MINOR_TO_KES },
            { header: 'Status', key: 'payment_status' },
        ],
        sql: `SELECT b.invoice_number, b.issued_at, b.due_date, s.external_reference AS subscriber_reference,
            s.display_name, sv.service_reference, b.description, b.subtotal_minor, b.tax_minor,
            b.total_minor, b.paid_minor, b.credited_minor, b.outstanding_minor, b.payment_status
            FROM billing_invoice_balances b
            JOIN subscribers s ON s.id = b.subscriber_id
            JOIN subscriber_services sv ON sv.id = b.service_id
            WHERE b.issued_at >= $1 AND b.issued_at < $2
            ORDER BY b.issued_at DESC, b.invoice_number DESC LIMIT $3`,
    },
    receipts: {
        file: 'receipts',
        columns: [
            { header: 'Recorded (UTC)', key: 'created_at' },
            { header: 'Receipt', key: 'external_reference' },
            { header: 'Source', key: 'source' },
            { header: 'Method', key: 'method' },
            { header: 'Subscriber reference', key: 'subscriber_reference' },
            { header: 'Subscriber', key: 'display_name' },
            { header: 'Amount (KES)', key: 'amount_minor', format: MINOR_TO_KES },
            { header: 'Allocated (KES)', key: 'allocated_minor', format: MINOR_TO_KES },
            { header: 'Unallocated (KES)', key: 'unallocated_minor', format: MINOR_TO_KES },
            { header: 'Reversed (KES)', key: 'reversed_minor', format: MINOR_TO_KES },
            { header: 'Reason', key: 'reason' },
        ],
        sql: `SELECT r.created_at, r.external_reference, r.source, COALESCE(t.provider, r.source) AS method,
            s.external_reference AS subscriber_reference, s.display_name, r.amount_minor,
            r.allocated_minor, r.unallocated_minor, r.reversed_minor, r.reason
            FROM billing_receipt_balances r
            JOIN subscribers s ON s.id = r.subscriber_id
            LEFT JOIN transactions t ON t.id = r.transaction_id
            WHERE r.created_at >= $1 AND r.created_at < $2
            ORDER BY r.created_at DESC, r.id DESC LIMIT $3`,
    },
    payments: {
        file: 'payments',
        columns: [
            { header: 'Created (UTC)', key: 'created_at' },
            { header: 'Provider', key: 'provider' },
            { header: 'Reference', key: 'reference_id' },
            { header: 'Phone', key: 'phone' },
            { header: 'Amount (KES)', key: 'amount', format: MAJOR_KES },
            { header: 'Status', key: 'status' },
        ],
        sql: `SELECT t.created_at, t.provider, t.reference_id, t.phone, t.amount, t.status
            FROM transactions t
            WHERE t.created_at >= $1 AND t.created_at < $2
            ORDER BY t.created_at DESC, t.id DESC LIMIT $3`,
    },
    reversals: {
        file: 'reversals',
        columns: [
            { header: 'Recorded (UTC)', key: 'created_at' },
            { header: 'Kind', key: 'kind' },
            { header: 'Invoice', key: 'invoice_number' },
            { header: 'Receipt', key: 'receipt_reference' },
            { header: 'Subscriber', key: 'display_name' },
            { header: 'Amount (KES)', key: 'amount_minor', format: MINOR_TO_KES },
            { header: 'Reason', key: 'reason' },
        ],
        sql: `SELECT v.created_at, v.kind, i.invoice_number, r.external_reference AS receipt_reference,
            s.display_name, v.amount_minor, v.reason
            FROM billing_reversals v
            JOIN billing_receipts r ON r.id = v.receipt_id
            JOIN subscribers s ON s.id = r.subscriber_id
            LEFT JOIN billing_invoices i ON i.id = v.invoice_id
            WHERE v.created_at >= $1 AND v.created_at < $2
            ORDER BY v.created_at DESC, v.id DESC LIMIT $3`,
    },
    credit_notes: {
        file: 'credit-notes',
        columns: [
            { header: 'Recorded (UTC)', key: 'created_at' },
            { header: 'Category', key: 'category' },
            { header: 'Invoice', key: 'invoice_number' },
            { header: 'Subscriber reference', key: 'subscriber_reference' },
            { header: 'Subscriber', key: 'display_name' },
            { header: 'Amount (KES)', key: 'amount_minor', format: MINOR_TO_KES },
            { header: 'Reason', key: 'reason' },
        ],
        sql: `SELECT c.created_at, c.category, i.invoice_number,
            s.external_reference AS subscriber_reference, s.display_name, c.amount_minor, c.reason
            FROM billing_credit_notes c
            JOIN billing_invoices i ON i.id = c.invoice_id
            JOIN subscribers s ON s.id = c.subscriber_id
            WHERE c.created_at >= $1 AND c.created_at < $2
            ORDER BY c.created_at DESC, c.id DESC LIMIT $3`,
    },
};

const AGING_ORDER = ['CURRENT', '1-30', '31-60', '60+'];

function shapeAging(rows) {
    const buckets = new Map(rows.map(row => [row.bucket, row]));
    return AGING_ORDER.map(bucket => {
        const row = buckets.get(bucket);
        return {
            bucket,
            invoices: count(row && row.invoices),
            outstandingMinor: minorString(row && row.outstanding_minor),
        };
    });
}

async function overview(range) {
    const params = [range.fromTs, range.toTs];
    const [invoices, receipts, methods, aging, monthly] = await Promise.all([
        query(INVOICE_SUMMARY, params),
        query(RECEIPT_SUMMARY, params),
        query(METHOD_SUMMARY, params),
        query(AGING_SUMMARY, params),
        query(MONTHLY_SUMMARY, params),
    ]);
    const invoice = invoices.rows[0] || {};
    const receipt = receipts.rows[0] || {};
    return {
        invoices: {
            count: count(invoice.invoices),
            invoicedMinor: minorString(invoice.invoiced_minor),
            collectedMinor: minorString(invoice.collected_minor),
            creditedMinor: minorString(invoice.credited_minor),
            outstandingMinor: minorString(invoice.outstanding_minor),
            paid: count(invoice.paid_invoices),
            partial: count(invoice.partial_invoices),
            unpaid: count(invoice.unpaid_invoices),
        },
        receipts: {
            count: count(receipt.receipts),
            receivedMinor: minorString(receipt.received_minor),
            reversedMinor: minorString(receipt.reversed_minor),
            unallocatedMinor: minorString(receipt.unallocated_minor),
            netMinor: String(minor(receipt.received_minor) - minor(receipt.reversed_minor)),
        },
        methods: methods.rows.map(row => ({
            method: row.method || 'UNKNOWN',
            count: count(row.receipts),
            totalMinor: minorString(row.total_minor),
        })),
        aging: shapeAging(aging.rows),
        monthly: monthly.rows.map(row => ({
            month: row.month,
            invoices: count(row.invoices),
            invoicedMinor: minorString(row.invoiced_minor),
            collectedMinor: minorString(row.collected_minor),
            creditedMinor: minorString(row.credited_minor),
        })),
    };
}

async function exportRows(type, range) {
    if (!Object.prototype.hasOwnProperty.call(EXPORTS, type)) throw problem('Unknown report type.');
    const config = EXPORTS[type];
    const result = await query(config.sql, [range.fromTs, range.toTs, MAX_ROWS]);
    const rows = result.rows.map(row => Object.fromEntries(config.columns.map(column => [
        column.key, column.format ? column.format(row[column.key], row) : row[column.key],
    ])));
    return {
        filename: `webcom-${config.file}-${range.from}-to-${range.to}.csv`,
        columns: config.columns,
        rows,
    };
}

module.exports = {
    MAX_ROWS,
    normalizeRange,
    csvCell,
    toCsv,
    overview,
    exportRows,
};
