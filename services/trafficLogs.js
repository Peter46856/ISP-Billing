'use strict';

/**
 * services/trafficLogs.js
 *
 * Queryable traffic samples mirrored from RADIUS accounting. Storage only:
 * these counters are not rated or charged, and they do not change balances.
 */

const { query } = require('../db');
const problem = (message, status = 400) => Object.assign(new Error(message), { status });
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

async function recordFromAccounting(client, { nas_id, service_id, fingerprint, occurred_at, bytes_in, bytes_out }) {
    if (!uuid(service_id) || !uuid(nas_id) || typeof fingerprint !== 'string' || !fingerprint) return;
    await client.query(`INSERT INTO traffic_logs
            (nas_id, service_id, subscriber_id, occurred_at, bytes_in, bytes_out, event_fingerprint)
        SELECT $1, s.id, s.subscriber_id, $2::timestamptz, $3::numeric, $4::numeric, $5
        FROM subscriber_services s WHERE s.id = $6
        ON CONFLICT (event_fingerprint) DO NOTHING`,
    [nas_id, occurred_at, bytes_in, bytes_out, fingerprint, service_id]);
}

async function list(filters = {}) {
    const limit = Number(filters.limit || 50), offset = Number(filters.offset || 0);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0) throw problem('Invalid pagination.', 400);
    const clauses = [];
    const values = [];
    if (filters.subscriber_id !== undefined) {
        if (!uuid(filters.subscriber_id)) throw problem('Invalid subscriber ID.', 400);
        values.push(filters.subscriber_id); clauses.push(`subscriber_id = $${values.length}`);
    }
    if (filters.service_id !== undefined) {
        if (!uuid(filters.service_id)) throw problem('Invalid service ID.', 400);
        values.push(filters.service_id); clauses.push(`service_id = $${values.length}`);
    }
    if (filters.from !== undefined) {
        if (!timestamp(filters.from)) throw problem('from must be a valid timestamp.', 400);
        values.push(filters.from); clauses.push(`occurred_at >= $${values.length}::timestamptz`);
    }
    if (filters.to !== undefined) {
        if (!timestamp(filters.to)) throw problem('to must be a valid timestamp.', 400);
        values.push(filters.to); clauses.push(`occurred_at <= $${values.length}::timestamptz`);
    }
    values.push(limit, offset);
    const result = await query(`SELECT id, nas_id, service_id, subscriber_id, occurred_at,
            bytes_in::text AS bytes_in, bytes_out::text AS bytes_out, created_at
        FROM traffic_logs ${clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''}
        ORDER BY occurred_at DESC, id DESC LIMIT $${values.length - 1} OFFSET $${values.length}`, values);
    return result.rows;
}

module.exports = { recordFromAccounting, list };
