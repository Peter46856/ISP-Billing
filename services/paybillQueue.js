'use strict';

/**
 * Read-only view of the PayBill confirmation queue.
 *
 * `/paybill-payments` used to return only the newest 100 rows with no filter,
 * so an unmatched receipt age could not be measured and a REVIEW row older
 * than 100 newer confirmations became invisible in the portal. This service
 * adds validated status/search filters, a page total and queue-age summary.
 *
 * It never changes money. Matching still goes through c2bPayments.matchPayment.
 */

const { query } = require('../db');

const problem = (message, status = 400) => Object.assign(new Error(message), { status });
const searchable = /^[A-Za-z0-9]{1,100}$/;

function filters(params) {
    const input = params || {};
    const status = (input.status === undefined || input.status === '') ? 'REVIEW' : String(input.status).toUpperCase();
    if (!['REVIEW', 'MATCHED', 'ALL'].includes(status)) throw problem('Status must be REVIEW, MATCHED or ALL.');
    const q = typeof input.q === 'string' ? input.q.trim() : '';
    if (q && !searchable.test(q)) throw problem('Search must be an account or receipt fragment of letters and digits, up to 100 characters.');
    const limit = input.limit === undefined ? 50 : Number(input.limit);
    const offset = input.offset === undefined ? 0 : Number(input.offset);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw problem('Limit must be between 1 and 200.');
    if (!Number.isSafeInteger(offset) || offset < 0) throw problem('Offset must be a non-negative integer.');
    return { status, q: q.toUpperCase(), limit, offset };
}

async function summary(staleMinutes) {
    const row = (await query(`SELECT
            COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE status = 'REVIEW')::int AS review,
            COUNT(*) FILTER (WHERE status = 'MATCHED')::int AS matched,
            COALESCE(SUM(amount_minor) FILTER (WHERE status = 'REVIEW'), 0)::bigint::text AS review_amount_minor,
            MIN(created_at) FILTER (WHERE status = 'REVIEW') AS oldest_review_at,
            COUNT(*) FILTER (WHERE status = 'REVIEW' AND created_at < NOW() - ($1::int * interval '1 minute'))::int AS stale_review
        FROM mpesa_c2b_payments`, [staleMinutes])).rows[0];
    return {
        total: row.total,
        review: row.review,
        matched: row.matched,
        review_amount_minor: row.review_amount_minor,
        oldest_review_at: row.oldest_review_at || null,
        stale_review: row.stale_review,
        stale_after_minutes: staleMinutes,
    };
}

async function listPayments(params, staleMinutes) {
    const f = filters(params);
    const where = [];
    const values = [];
    if (f.status !== 'ALL') {
        values.push(f.status);
        where.push(`p.status = $${values.length}`);
    }
    if (f.q) {
        values.push('%' + f.q + '%');
        where.push(`(p.account_reference LIKE $${values.length} OR p.receipt_number LIKE $${values.length})`);
    }
    const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const page = values.slice();
    page.push(f.limit, f.offset);
    const payments = (await query(`SELECT p.id, p.receipt_number, p.account_reference, p.amount_minor::text,
            p.status, p.service_id, p.created_at, s.billing_account, s.service_reference, sub.display_name
        FROM mpesa_c2b_payments p
        LEFT JOIN subscriber_services s ON s.id = p.service_id
        LEFT JOIN subscribers sub ON sub.id = s.subscriber_id
        ${clause}
        ORDER BY p.created_at DESC, p.id DESC
        LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, page)).rows;
    const total = (await query(`SELECT COUNT(*)::int AS count FROM mpesa_c2b_payments p ${clause}`, values.slice(0, values.length))).rows[0].count;
    return { payments, total, ...f, summary: await summary(staleMinutes) };
}

async function countStaleReview(staleMinutes) {
    const row = (await query(`SELECT COUNT(*)::int AS count FROM mpesa_c2b_payments
        WHERE status = 'REVIEW' AND created_at < NOW() - ($1::int * interval '1 minute')`, [staleMinutes])).rows[0];
    return row.count;
}

module.exports = { filters, listPayments, countStaleReview };
