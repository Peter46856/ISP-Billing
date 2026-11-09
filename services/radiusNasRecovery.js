'use strict';
const crypto = require('crypto');
const net = require('net');
const { withTransaction } = require('../db');
async function recordNasEvent(body) {
    if (!body || !net.isIPv4(body.nas_ip) || !['Accounting-On', 'Accounting-Off'].includes(body.status)) throw Object.assign(new Error('Invalid NAS event.'), { status: 400 });
    const raw = String(body.event_timestamp || '');
    const valid = /^\d{1,10}$/.test(raw) && Number(raw) >= 946684800 && Number(raw) <= 4294967295;
    const eventAt = valid ? new Date(Number(raw) * 1000) : null;
    const fingerprint = crypto.createHash('sha256').update(body.status + ':' + raw).digest('hex');
    return withTransaction(async client => {
        const nas = await client.query('SELECT id FROM network_access_servers WHERE radius_source_ip = $1::inet AND radius_enabled = TRUE', [body.nas_ip]);
        if (nas.rowCount !== 1) throw Object.assign(new Error('Unknown NAS.'), { status: 403 });
        const id = nas.rows[0].id;
        // Match admission/accounting lock order. NO KEY UPDATE below permits FK checks.
        await client.query(`SELECT s.id FROM subscriber_services s JOIN service_network_configs c ON c.service_id = s.id
            WHERE c.nas_id = $1 ORDER BY s.id FOR UPDATE OF s`, [id]);
        const state = (await client.query('SELECT radius_reset_at FROM network_access_servers WHERE id = $1 FOR NO KEY UPDATE', [id])).rows[0];
        const previous = await client.query('SELECT id FROM radius_nas_events WHERE nas_id = $1 AND fingerprint = $2', [id, fingerprint]);
        if (previous.rowCount) return { duplicate: true };
        let outcome = 'APPLIED';
        let detail = null;
        if (!eventAt || eventAt.getTime() > Date.now() || eventAt.getTime() < Date.now() - 7 * 86400000) {
            outcome = 'REVIEW'; detail = 'An explicit, non-future NAS timestamp within seven days is required.';
        } else if (state.radius_reset_at && eventAt <= new Date(state.radius_reset_at)) {
            outcome = 'IGNORED'; detail = 'Event does not advance the NAS accounting boundary.';
        }
        let closed = 0;
        if (outcome === 'APPLIED') {
            const sessions = await client.query(`UPDATE radius_sessions SET stopped_at = $1, stop_source = 'NAS_RESET'
                WHERE nas_id = $2 AND stopped_at IS NULL AND last_event_at < $1`, [eventAt, id]);
            closed = sessions.rowCount;
            await client.query(`UPDATE radius_login_reservations r SET expires_at = LEAST(expires_at, $1), cancelled_at = $1
                WHERE nas_id = $2 AND created_at < $1 AND cancelled_at IS NULL
                  AND (claimed_session_id IS NULL OR EXISTS
                    (SELECT 1 FROM radius_sessions s WHERE s.nas_id = r.nas_id AND s.unique_session_id = r.claimed_session_id AND s.last_event_at < $1))`, [eventAt, id]);
            await client.query('UPDATE network_access_servers SET radius_reset_at = $1, radius_accounting_state = $2 WHERE id = $3', [eventAt, body.status === 'Accounting-On' ? 'ON' : 'OFF', id]);
        }
        const result = await client.query(`INSERT INTO radius_nas_events (nas_id, fingerprint, status, event_at, outcome, detail, sessions_closed)
            VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`, [id, fingerprint, body.status, eventAt, outcome, detail, closed]);
        await client.query(`INSERT INTO admin_audit_log (admin_username, action, resource_type, resource_id, details_json)
            VALUES ('radius-bridge', 'NAS_ACCOUNTING_BOUNDARY', 'network_access_servers', $1, $2)`,
        [id, JSON.stringify({ event_id: result.rows[0].id, status: body.status, outcome, sessions_closed: closed, detail })]);
        return { duplicate: false, outcome, sessions_closed: closed };
    });
}
module.exports = { recordNasEvent };
