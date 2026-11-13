'use strict';
const { withTransaction, query } = require('../db');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function reasonValid(reason) { return typeof reason === 'string' && reason.trim().length >= 10 && reason.length <= 1000; }
const fail = (res, err) => res.status(err.status || 500).json({ error: err.status ? err.message : 'RADIUS recovery operation failed.' });
const problem = (message, status) => Object.assign(new Error(message), { status });
async function audit(client, req, action, resource, id, details) {
    await client.query(`INSERT INTO admin_audit_log (admin_username, action, resource_type, resource_id, details_json, ip_address)
        VALUES ($1, $2, $3, $4, $5, $6)`, [req.admin.sub, action, resource, id, JSON.stringify(details), req.ip]);
}
async function setPolicy(req, res) {
    const { max_sessions, reason } = req.body || {};
    if (!uuid.test(req.params.id) || !Number.isInteger(max_sessions) || max_sessions < 1 || max_sessions > 16 || !reasonValid(reason)) return res.status(400).json({ error: 'Service ID, max_sessions 1-16 and reason (10-1000 characters) required.' });
    try {
        await withTransaction(async client => {
            const service = await client.query(`SELECT c.service_id, c.max_sessions, s.archived_at FROM service_network_configs c JOIN subscriber_services s ON s.id = c.service_id
                WHERE c.service_id = $1 AND c.auth_mode = 'RADIUS' FOR UPDATE OF s`, [req.params.id]);
            if (!service.rowCount) throw problem('RADIUS service not found.', 404);
            if (service.rows[0].archived_at) throw problem('Restore the service before changing its RADIUS policy.', 409);
            await client.query('UPDATE service_network_configs SET max_sessions = $1 WHERE service_id = $2', [max_sessions, req.params.id]);
            await audit(client, req, 'SET_RADIUS_SESSION_LIMIT', 'subscriber_services', req.params.id, { previous_limit: service.rows[0].max_sessions, max_sessions, reason: reason.trim() });
        });
        return res.json({ max_sessions });
    } catch (err) { return fail(res, err); }
}
async function closeStaleSession(req, res) {
    const { reason, confirmed_disconnected } = req.body || {};
    if (!uuid.test(req.params.id) || !reasonValid(reason) || confirmed_disconnected !== true) return res.status(400).json({ error: 'Session ID, confirmed_disconnected=true and reason (10-1000 characters) required.' });
    try {
        await withTransaction(async client => {
            const identity = await client.query('SELECT service_id FROM radius_sessions WHERE id = $1', [req.params.id]);
            if (!identity.rowCount) throw problem('Session not found.', 404);
            await client.query('SELECT id FROM subscriber_services WHERE id = $1 FOR UPDATE', [identity.rows[0].service_id]);
            const result = await client.query(`SELECT id, stopped_at, last_event_at, last_event_at < NOW() - interval '15 minutes' AS stale
                FROM radius_sessions WHERE id = $1 FOR UPDATE`, [req.params.id]);
            const before = result.rows[0];
            if (before.stopped_at || !before.stale) throw problem('Only open sessions stale for more than 15 minutes can be closed.', 409);
            await client.query("UPDATE radius_sessions SET stopped_at = NOW(), stop_source = 'ADMIN_CONFIRMED' WHERE id = $1", [req.params.id]);
            await audit(client, req, 'CLOSE_STALE_RADIUS_SESSION', 'radius_sessions', req.params.id, { reason: reason.trim(), confirmed_disconnected, before });
        });
        return res.json({ closed: true, network_disconnect_sent: false });
    } catch (err) { return fail(res, err); }
}
async function listReservations(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid service ID.' });
    try {
        const result = await query(`SELECT created_at, expires_at, claimed_session_id, cancelled_at,
            expires_at <= NOW() AS expired FROM radius_login_reservations WHERE service_id = $1 ORDER BY created_at DESC LIMIT 100`, [req.params.id]);
        return res.json({ reservations: result.rows });
    } catch (err) { return fail(res, err); }
}
async function listNasEvents(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid NAS ID.' });
    try {
        const result = await query(`SELECT id, status, event_at, outcome, detail, sessions_closed, received_at
            FROM radius_nas_events WHERE nas_id = $1 ORDER BY received_at DESC LIMIT 100`, [req.params.id]);
        return res.json({ events: result.rows });
    } catch (err) { return fail(res, err); }
}
module.exports = { listNasEvents, setPolicy, closeStaleSession, listReservations };
