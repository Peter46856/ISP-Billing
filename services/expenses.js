'use strict';

/**
 * services/expenses.js
 *
 * Append-only operating expense ledger. An expense is financial evidence: it
 * is never edited or deleted. A correction is entered as a new expense that
 * references the original in its description.
 */

const { query, withTransaction } = require('../db');
const problem = (message, status = 400) => Object.assign(new Error(message), { status });
const text = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value + 'T00:00:00.000Z'));

async function create(body, actor, ip) {
    const data = body || {};
    const category = typeof data.category === 'string' ? data.category.trim().toUpperCase() : '';
    const amount = data.amount_minor;
    if (!text(category, 50) || typeof amount !== 'string' || !/^[1-9][0-9]{0,11}$/.test(amount) ||
        !date(data.expense_date) || !text(data.description, 1000) ||
        (data.recorded_by !== undefined && data.recorded_by !== null && data.recorded_by !== '' && !text(data.recorded_by, 100))) {
        throw problem('Provide category, positive amount_minor string, YYYY-MM-DD expense_date and description.', 400);
    }
    const recordedBy = data.recorded_by ? String(data.recorded_by).trim() : (actor || 'SYSTEM');
    return withTransaction(async client => {
        const result = await client.query(`INSERT INTO expenses
                (category, amount_minor, expense_date, description, recorded_by)
            VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [category, amount, data.expense_date, data.description.trim(), recordedBy]);
        await client.query(`INSERT INTO admin_audit_log (admin_username, action, resource_type, resource_id, details_json, ip_address)
            VALUES ($1,'CREATE_EXPENSE','expenses',$2,$3,$4)`,
        [actor || 'SYSTEM', result.rows[0].id, JSON.stringify({ category, amount_minor: amount, expense_date: data.expense_date }), ip]);
        return { expense: result.rows[0] };
    });
}

function filterSql(filters) {
    const clauses = [];
    const values = [];
    if (filters.from !== undefined) {
        if (!date(filters.from)) throw problem('from must be YYYY-MM-DD.', 400);
        values.push(filters.from); clauses.push(`expense_date >= $${values.length}::date`);
    }
    if (filters.to !== undefined) {
        if (!date(filters.to)) throw problem('to must be YYYY-MM-DD.', 400);
        values.push(filters.to); clauses.push(`expense_date <= $${values.length}::date`);
    }
    if (filters.category) {
        values.push(String(filters.category).trim().toUpperCase()); clauses.push(`category = $${values.length}`);
    }
    return { where: clauses.length ? 'WHERE ' + clauses.join(' AND ') : '', values };
}

async function list(filters = {}) {
    const limit = Number(filters.limit || 50), offset = Number(filters.offset || 0);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0) {
        throw problem('Invalid pagination.', 400);
    }
    const { where, values } = filterSql(filters);
    const params = [...values, limit, offset];
    const result = await query(`SELECT * FROM expenses ${where}
        ORDER BY expense_date DESC, created_at DESC, id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    return result.rows;
}

async function totals(filters = {}) {
    const { where, values } = filterSql(filters);
    const [result, profit] = await Promise.all([
        query(`SELECT category, SUM(amount_minor)::text AS total_minor FROM expenses ${where}
            GROUP BY category ORDER BY category`, values),
        query(`SELECT month, collected_minor::text, expense_minor::text, net_minor::text
            FROM billing_profit_loss
            WHERE ($1::date IS NULL OR month >= to_char($1::date, 'YYYY-MM'))
              AND ($2::date IS NULL OR month <= to_char($2::date, 'YYYY-MM'))
            ORDER BY month`, [filters.from || null, filters.to || null]),
    ]);
    const byCategory = Object.fromEntries(result.rows.map(row => [row.category, row.total_minor]));
    const total = result.rows.reduce((sum, row) => sum + BigInt(row.total_minor), 0n);
    return {
        total_minor: total.toString(),
        by_category: byCategory,
        profit_loss: profit.rows,
        net_minor: profit.rows.reduce((sum, row) => sum + BigInt(row.net_minor), 0n).toString(),
    };
}

module.exports = { create, list, totals };
