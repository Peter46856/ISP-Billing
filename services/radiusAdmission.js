'use strict';
const net = require('net');
const { withTransaction } = require('../db');
const tokenPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function parseToken(value) {
    if (value === undefined || value === '') return null;
    if (typeof value !== 'string') throw Object.assign(new Error('Invalid admission token.'), { status: 400 });
    if (/^0x[0-9a-f]+$/i.test(value)) value = Buffer.from(value.slice(2), 'hex').toString('utf8');
    if (value.startsWith('billing:')) value = value.slice(8);
    if (!tokenPattern.test(value)) throw Object.assign(new Error('Invalid admission token.'), { status: 400 });
    return value.toLowerCase();
}
async function admitLogin(body) {
    const token = parseToken(body?.admission_token);
    if (!token || typeof body.username !== 'string' || !/^[a-zA-Z0-9_.@-]{1,64}$/.test(body.username) || !net.isIPv4(body.nas_ip)) {
        throw Object.assign(new Error('Invalid login admission request.'), { status: 400 });
    }
    return withTransaction(async client => {
        // Shared lock order with accounting and admin recovery: service, then session/reservation.
        const matched = await client.query(`SELECT c.service_id, c.nas_id, c.max_sessions FROM service_network_configs c
            JOIN subscriber_services s ON s.id = c.service_id JOIN network_access_servers n ON n.id = c.nas_id
            LEFT JOIN service_billing_policies b ON b.service_id=s.id
            WHERE c.username = $1 AND n.radius_source_ip = $2::inet AND n.radius_enabled = TRUE
                AND c.auth_mode = 'RADIUS' AND s.status = 'ACTIVE' AND NOT COALESCE(b.enabled AND b.manual_hold,FALSE) AND s.access_type = 'PPPOE'
            FOR UPDATE OF s`, [body.username, body.nas_ip]);
        if (matched.rowCount !== 1) throw Object.assign(new Error('Service is not eligible for admission.'), { status: 403 });
        const service = matched.rows[0];
        const nas = await client.query('SELECT radius_accounting_state FROM network_access_servers WHERE id = $1', [service.nas_id]);
        if (nas.rows[0].radius_accounting_state === 'OFF') throw Object.assign(new Error('NAS accounting is offline.'), { status: 403 });
        const previous = await client.query(`SELECT r.service_id, r.nas_id, r.claimed_session_id, r.cancelled_at, r.expires_at > NOW() AS live,
            EXISTS (SELECT 1 FROM radius_sessions s WHERE s.nas_id = r.nas_id AND s.unique_session_id = r.claimed_session_id AND s.stopped_at IS NULL) AS session_open
            FROM radius_login_reservations r WHERE r.token = $1`, [token]);
        if (previous.rowCount) {
            const row = previous.rows[0];
            if (!row.cancelled_at && row.service_id === service.service_id && row.nas_id === service.nas_id &&
                (row.claimed_session_id ? row.session_open : row.live)) return { duplicate: true };
            throw Object.assign(new Error('Admission token is no longer eligible.'), { status: 403 });
        }
        const occupied = await client.query(`SELECT
            (SELECT COUNT(*) FROM radius_sessions WHERE service_id = $1 AND stopped_at IS NULL) +
            (SELECT COUNT(*) FROM radius_login_reservations WHERE service_id = $1 AND claimed_session_id IS NULL AND cancelled_at IS NULL AND expires_at > NOW()) AS count`, [service.service_id]);
        if (Number(occupied.rows[0].count) >= service.max_sessions) throw Object.assign(new Error('Concurrent session limit reached.'), { status: 403 });
        await client.query('INSERT INTO radius_login_reservations (token, service_id, nas_id) VALUES ($1, $2, $3)', [token, service.service_id, service.nas_id]);
        return { duplicate: false };
    });
}
module.exports = { admitLogin, parseToken };
