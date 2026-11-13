'use strict';
const net = require('net');
const crypto = require('crypto');
const { admitLogin } = require('../services/radiusAdmission');
const { query, withTransaction } = require('../db');
const { decryptSecret } = require('../utils/crypto');
const { recordNasEvent } = require('../services/radiusNasRecovery');
const { recordAccounting } = require('../services/radiusAccounting');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function authorize(req, res) {
    const { username, nas_ip } = req.body || {};
    if (String(req.body?.policy_version) !== '2') return res.status(400).end();
    if (typeof username !== 'string' || !/^[a-zA-Z0-9_.@-]{1,64}$/.test(username) || !net.isIPv4(nas_ip)) return res.status(400).end();
    try {
        const result = await query(`SELECT c.encrypted_password,
            CASE WHEN b.enabled AND NOT EXISTS(SELECT 1 FROM billing_invoice_balances i WHERE i.service_id=s.id AND i.outstanding_minor=0 AND i.period_start<=(NOW() AT TIME ZONE 'Africa/Nairobi')::date AND i.period_end>(NOW() AT TIME ZONE 'Africa/Nairobi')::date) THEN b.restricted_rate ELSE c.expected_rate END AS expected_rate,
            CASE WHEN b.enabled AND NOT EXISTS(SELECT 1 FROM billing_invoice_balances i WHERE i.service_id=s.id AND i.outstanding_minor=0 AND i.period_start<=(NOW() AT TIME ZONE 'Africa/Nairobi')::date AND i.period_end>(NOW() AT TIME ZONE 'Africa/Nairobi')::date) THEN b.restricted_profile ELSE c.profile_name END AS profile_name
            FROM service_network_configs c JOIN subscriber_services s ON s.id = c.service_id
            JOIN network_access_servers n ON n.id = c.nas_id
            LEFT JOIN service_billing_policies b ON b.service_id=s.id
            WHERE c.username = $1 AND n.radius_source_ip = $2::inet AND n.radius_enabled = TRUE
                AND c.auth_mode = 'RADIUS' AND n.radius_accounting_state <> 'OFF' AND s.access_type = 'PPPOE' AND s.status = 'ACTIVE' AND s.archived_at IS NULL AND NOT COALESCE(b.enabled AND b.manual_hold,FALSE)`, [username, nas_ip]);
        if (result.rowCount !== 1) return res.status(403).end();
        const row = result.rows[0];
        const attr = (type, value) => ({ type, value: [value], op: ':=', do_xlat: false });
        // FreeRADIUS performs PAP/CHAP password verification; this is not Auth-Type Accept.
        const admissionToken = 'billing:' + crypto.randomUUID();
        return res.json({
            'control:Tmp-String-0': attr('string', admissionToken),
            'reply:Class': attr('string', admissionToken),
            'control:Cleartext-Password': attr('string', decryptSecret(row.encrypted_password)),
            'reply:Mikrotik-Rate-Limit': attr('string', row.expected_rate),
            'reply:Mikrotik-Group': attr('string', row.profile_name),
            'reply:Acct-Interim-Interval': attr('integer', 300),
        });
    } catch (_err) { return res.status(503).end(); }
}
async function admit(req, res) {
    try { await admitLogin(req.body); return res.status(204).end(); }
    catch (err) { return res.status(err.status || 503).end(); }
}
async function accounting(req, res) {
    try {
        if (['Accounting-On', 'Accounting-Off'].includes(req.body?.status)) await recordNasEvent(req.body);
        else await recordAccounting(req.body);
        return res.status(204).end();
    }
    catch (err) { return res.status(err.status || 503).end(); }
}
async function enableRadiusNas(req, res) {
    const { source_ip, reason } = req.body || {};
    if (!uuid.test(req.params.id) || !net.isIPv4(source_ip) || typeof reason !== 'string' || reason.trim().length < 10 || reason.length > 1000) return res.status(400).json({ error: 'NAS ID, IPv4 packet source and reason (10–1000 characters) required.' });
    try {
        await withTransaction(async client => {
            const existing = await client.query('SELECT id, radius_source_ip FROM network_access_servers WHERE id = $1 FOR UPDATE', [req.params.id]);
            if (!existing.rowCount) throw Object.assign(new Error('NAS not found.'), { status: 404 });
            if (existing.rows[0].radius_source_ip) throw Object.assign(new Error('NAS RADIUS binding already exists; reassignment is not supported.'), { status: 409 });
            await client.query('UPDATE network_access_servers SET radius_source_ip = $1, radius_enabled = TRUE WHERE id = $2', [source_ip, req.params.id]);
            await client.query(`INSERT INTO admin_audit_log (admin_username, action, resource_type, resource_id, details_json, ip_address)
                VALUES ($1, 'ENABLE_RADIUS_NAS', 'network_access_servers', $2, $3, $4)`, [req.admin.sub, req.params.id, JSON.stringify({ source_ip, reason: reason.trim() }), req.ip]);
        });
        return res.status(201).json({ configured: true });
    } catch (err) { return res.status(err.code === '23505' ? 409 : err.status || 500).json({ error: 'Could not bind NAS to RADIUS. Verify ID, unique packet source and existing binding.' }); }
}
async function listSessions(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid service ID.' });
    try {
        const result = await query(`SELECT id, nas_id, session_id, username, started_at, last_event_at, stopped_at,
            session_seconds::text, input_bytes::text, output_bytes::text, framed_ip, stop_source, wire_unique_session_id,
            (stopped_at IS NULL AND last_event_at < NOW() - interval '15 minutes') AS stale
            FROM radius_sessions WHERE service_id = $1 ORDER BY last_event_at DESC LIMIT 100`, [req.params.id]);
        return res.json({ sessions: result.rows });
    } catch (_err) { return res.status(500).json({ error: 'Could not load accounting sessions.' }); }
}
module.exports = { admit, authorize, accounting, enableRadiusNas, listSessions };
