'use strict';
const crypto = require('crypto');
const net = require('net');
const { withTransaction } = require('../db');
const { parseToken } = require('./radiusAdmission');
const { canonicalJson } = require('./paymentEventInbox');
const { recordFromAccounting } = require('./trafficLogs');
const bad = message => Object.assign(new Error(message), { status: 400 });
function value(v, max) { return typeof v === 'string' && v.length > 0 && v.length <= max; }
function callerStationId(value) {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || value.length > 128 || [...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) throw bad('Invalid calling station identity.');
    return value.trim() || null;
}
function unsigned(v, fallback = '0') {
    const raw = v === undefined || v === '' ? fallback : String(v);
    if (!/^\d{1,10}$/.test(raw) || BigInt(raw) > 4294967295n) throw bad('Invalid accounting counter.');
    return BigInt(raw);
}
function normalizeAccounting(body) {
    if (!body || !net.isIPv4(body.nas_ip) || !value(body.username, 64) || !value(body.session_id, 128) || !value(body.unique_session_id, 128) ||
        !['Start', 'Interim-Update', 'Stop'].includes(body.status)) throw bad('Invalid accounting identity or event type.');
    const seconds = unsigned(body.session_seconds);
    const input = unsigned(body.input_octets) + unsigned(body.input_gigawords) * 4294967296n;
    const output = unsigned(body.output_octets) + unsigned(body.output_gigawords) * 4294967296n;
    const timestamp = body.event_timestamp && String(body.event_timestamp) !== '0' ? unsigned(body.event_timestamp).toString() : null;
    const delay = unsigned(body.delay_seconds);
    const eventTime = timestamp ? Number(timestamp) * 1000 : Date.now() - Number(delay) * 1000;
    if (eventTime > Date.now() + 300000) throw bad('Accounting event is in the future.');
    if (body.framed_ip && !net.isIPv4(body.framed_ip)) throw bad('Invalid framed IP.');
    return { username: body.username, nas_ip: body.nas_ip, session_id: body.session_id,
        unique_session_id: body.unique_session_id, status: body.status, session_seconds: seconds.toString(),
        input_bytes: input.toString(), output_bytes: output.toString(), event_timestamp: timestamp,
        framed_ip: body.framed_ip || null, calling_station_id: callerStationId(body.calling_station_id), admission_token: parseToken(body.admission_token), eventTime: new Date(eventTime), startedAt: new Date(eventTime - Number(seconds) * 1000) };
}
async function recordFraudIndicators(client, event, serviceId) {
    const write = async (type, key) => client.query(`INSERT INTO radius_fraud_alerts(service_id,alert_type,alert_key)
        VALUES($1,$2,$3) ON CONFLICT(service_id,alert_type,alert_key) DO NOTHING`, [serviceId, type, key]);
    if (event.caller_station_id && event.status !== 'Stop') {
        const other = await client.query(`SELECT calling_station_id FROM radius_sessions WHERE service_id=$1 AND stopped_at IS NULL
          AND last_event_at>NOW()-interval '10 minutes' AND calling_station_id IS NOT NULL AND calling_station_id<>$2 LIMIT 1`, [serviceId, event.caller_station_id]);
        if (other.rowCount) {
            const pair = [event.caller_station_id, other.rows[0].calling_station_id].sort().join('|');
            await write('DEVICE_CONCURRENCY', crypto.createHash('sha256').update(serviceId + '|' + pair).digest('hex'));
        }
    }
    if (event.framed_ip && event.status !== 'Stop') {
        const other = await client.query(`SELECT service_id FROM radius_sessions WHERE framed_ip=$1::inet AND service_id<>$2 AND stopped_at IS NULL
          AND last_event_at>NOW()-interval '10 minutes' LIMIT 1`, [event.framed_ip, serviceId]);
        if (other.rowCount) {
            const pair = [serviceId, other.rows[0].service_id].sort().join('|');
            await write('IP_CONFLICT', crypto.createHash('sha256').update(pair + '|' + event.framed_ip).digest('hex'));
        }
    }
}
async function recordAccounting(body) {
    const event = normalizeAccounting(body);
    // Receive time/delay varies on retransmission; deduplicate stable accounting values.
    const { eventTime, startedAt, ...identity } = event;
    const fingerprint = crypto.createHash('sha256').update(canonicalJson(identity)).digest('hex');
    return withTransaction(async client => {
        const match = await client.query(`SELECT c.service_id, c.nas_id FROM service_network_configs c
            JOIN network_access_servers n ON n.id = c.nas_id
            JOIN subscriber_services s ON s.id = c.service_id
            WHERE n.radius_source_ip = $1::inet AND n.radius_enabled = TRUE
              AND c.auth_mode = 'RADIUS' AND c.username = $2 AND s.access_type = 'PPPOE' FOR UPDATE OF s`, [event.nas_ip, event.username]);
        if (match.rowCount !== 1) throw Object.assign(new Error('Unknown RADIUS service.'), { status: 403 });
        const { service_id, nas_id } = match.rows[0];
        const state = (await client.query('SELECT radius_reset_at FROM network_access_servers WHERE id = $1', [nas_id])).rows[0];
        // Serialize same-NAS session updates, including first-event races.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [nas_id + ':' + event.unique_session_id]);
        const existing = await client.query(`SELECT service_id, unique_session_id, wire_unique_session_id, last_event_at FROM radius_sessions
            WHERE nas_id = $1 AND (($3::uuid IS NOT NULL AND admission_token = $3) OR ($3::uuid IS NULL AND unique_session_id = $2))`, [nas_id, event.unique_session_id, event.admission_token]);
        if (existing.rowCount && existing.rows[0].service_id !== service_id) throw bad('Accounting session identity conflict.');
        if (existing.rowCount && existing.rows[0].wire_unique_session_id && existing.rows[0].wire_unique_session_id !== event.unique_session_id) throw bad('Admission token was reused for another wire session.');
        const sessionKey = existing.rows[0]?.unique_session_id || (event.admission_token
            ? crypto.createHash('sha256').update(event.unique_session_id + ':' + event.admission_token).digest('hex') : event.unique_session_id);
        let reservation = null;
        if (event.admission_token) {
            const found = await client.query('SELECT service_id, nas_id, claimed_session_id, cancelled_at, created_at FROM radius_login_reservations WHERE token = $1 FOR UPDATE', [event.admission_token]);
            reservation = found.rows[0];
            if (!reservation || reservation.service_id !== service_id || reservation.nas_id !== nas_id ||
                (reservation.claimed_session_id && reservation.claimed_session_id !== sessionKey)) throw bad('Accounting admission token conflicts with this session.');
        }
        const boundary = state.radius_reset_at ? new Date(state.radius_reset_at) : null;
        const olderSession = !existing.rowCount || new Date(existing.rows[0].last_event_at) < boundary;
        const olderAdmission = !reservation || new Date(reservation.created_at) < boundary;
        const reset = reservation?.cancelled_at ? new Date(reservation.cancelled_at)
            : (boundary && eventTime < boundary && olderSession && olderAdmission ? boundary : null);
        const inserted = await client.query(`INSERT INTO radius_accounting_events (nas_id, service_id, fingerprint, event)
            VALUES ($1, $2, $3, $4) ON CONFLICT (nas_id, fingerprint) DO NOTHING RETURNING id`,
        [nas_id, service_id, fingerprint, JSON.stringify(identity)]);
        if (!inserted.rowCount) return { duplicate: true };
        await client.query(`INSERT INTO radius_sessions
            (nas_id, service_id, unique_session_id, session_id, username, started_at, last_event_at, stopped_at,
             session_seconds, input_bytes, output_bytes, framed_ip, wire_unique_session_id, admission_token, stop_source, calling_station_id)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
            ON CONFLICT (nas_id, unique_session_id) DO UPDATE SET
                started_at = LEAST(radius_sessions.started_at, EXCLUDED.started_at),
                last_event_at = GREATEST(radius_sessions.last_event_at, EXCLUDED.last_event_at),
                stopped_at = COALESCE(radius_sessions.stopped_at, EXCLUDED.stopped_at),
                stop_source = COALESCE(radius_sessions.stop_source, EXCLUDED.stop_source),
                session_seconds = GREATEST(radius_sessions.session_seconds, EXCLUDED.session_seconds),
                input_bytes = GREATEST(radius_sessions.input_bytes, EXCLUDED.input_bytes),
                output_bytes = GREATEST(radius_sessions.output_bytes, EXCLUDED.output_bytes),
                framed_ip = CASE WHEN EXCLUDED.last_event_at >= radius_sessions.last_event_at THEN COALESCE(EXCLUDED.framed_ip, radius_sessions.framed_ip) ELSE radius_sessions.framed_ip END,
                calling_station_id = CASE WHEN EXCLUDED.last_event_at >= radius_sessions.last_event_at THEN COALESCE(EXCLUDED.calling_station_id, radius_sessions.calling_station_id) ELSE radius_sessions.calling_station_id END`,
        [nas_id, service_id, sessionKey, event.session_id, event.username, startedAt, eventTime,
            reset || (event.status === 'Stop' ? eventTime : null), event.session_seconds, event.input_bytes, event.output_bytes, event.framed_ip,
            event.unique_session_id, event.admission_token, reset ? 'NAS_RESET' : (event.status === 'Stop' ? 'ACCOUNTING_STOP' : null), event.calling_station_id]);
        await recordFromAccounting(client, {
            nas_id, service_id, fingerprint: 'traffic:' + fingerprint, occurred_at: eventTime,
            bytes_in: event.input_bytes, bytes_out: event.output_bytes,
        });
        await recordFraudIndicators(client, event, service_id);
        if (event.admission_token) {
            await client.query('UPDATE radius_login_reservations SET claimed_session_id = $1 WHERE token = $2', [sessionKey, event.admission_token]);
        }
        return { duplicate: false };
    });
}
module.exports = { normalizeAccounting, recordAccounting };
