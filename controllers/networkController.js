'use strict';
const { query, withTransaction } = require('../db');
const appConfig = require('../config/env');
const { encryptSecret } = require('../utils/crypto');
const { renderSetupScript } = require('../services/routerSetupScript');
const logger = require('../utils/logger');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const text = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const problem = (message, status) => Object.assign(new Error(message), { status });
function failure(res, err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Router name, username or pending job already exists.' });
    // Avoid logging request/driver objects that could contain network credentials.
    logger.error({ code: err.code || 'NETWORK_OPERATION' }, '[NETWORK ADMIN] Operation failed');
    return res.status(err.status || 500).json({ error: err.status ? err.message : 'Network operation failed.' });
}
async function audit(client, req, action, type, id, details) {
    await client.query(`INSERT INTO admin_audit_log (admin_username, action, resource_type, resource_id, details_json, ip_address)
        VALUES ($1, $2, $3, $4, $5, $6)`, [req.admin.sub, action, type, id, JSON.stringify(details), req.ip]);
}
async function createNas(req, res) {
    const { name, host, port = 443, api_username, password } = req.body || {};
    if (!text(name, 100) || !text(host, 253) || !/^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(host) ||
        !Number.isInteger(port) || port < 1 || port > 65535 || !text(api_username, 100) || !text(password, 512)) {
        return res.status(400).json({ error: 'Valid name, IPv4/DNS host, port, api_username and password required. HTTPS and trusted TLS certificates are mandatory.' });
    }
    try {
        const nas = await withTransaction(async client => {
            const result = await client.query(`INSERT INTO network_access_servers (name, host, port, api_username, encrypted_password)
                VALUES ($1, $2, $3, $4, $5) RETURNING id, name, host, port, api_username, created_at`,
            [name.trim(), host, port, api_username, encryptSecret(password)]);
            await audit(client, req, 'CREATE_NAS', 'network_access_servers', result.rows[0].id, { name: name.trim(), host, port });
            return result.rows[0];
        });
        return res.status(201).json({ nas });
    } catch (err) { return failure(res, err); }
}
async function listNas(req, res) {
    try {
        const result = await query('SELECT id, name, host, port, api_username, created_at, radius_enabled, radius_source_ip, radius_accounting_state, radius_reset_at FROM network_access_servers ORDER BY name LIMIT 200');
        return res.json({ routers: result.rows });
    } catch (err) { return failure(res, err); }
}
async function downloadSetupScript(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid router ID.' });
    try {
        const router = await query('SELECT id, name, host, port, api_username FROM network_access_servers WHERE id = $1', [req.params.id]);
        if (!router.rowCount) return res.status(404).json({ error: 'Router not found.' });
        const plans = await query(`SELECT plan_name, speed_limit_up_down FROM pricing_plans
            WHERE is_active = TRUE ORDER BY plan_name LIMIT 200`);
        // Restricted profiles in use by enabled policies, so the generated
        // script matches the values the worker will actually enforce.
        const profiles = await query(`SELECT DISTINCT restricted_profile, restricted_rate FROM service_billing_policies
            WHERE enabled = TRUE ORDER BY restricted_profile LIMIT 50`);
        const script = renderSetupScript({
            router: router.rows[0],
            plans: plans.rows,
            restrictedProfiles: profiles.rows,
            publicBaseUrl: appConfig.publicBaseUrl,
            apiAllowedSource: appConfig.mikrotik.apiAllowedSource,
        });
        const filename = 'hotspot-billing-' + String(router.rows[0].name)
            .replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) + '.rsc';
        res.set({
            'Content-Type': 'text/plain; charset=utf-8',
            'Content-Disposition': `attachment; filename="${filename}"`,
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'no-store',
        });
        return res.send(script);
    } catch (err) { return failure(res, err); }
}
async function configureService(req, res) {
    const { nas_id, username, password, profile_name, reason, auth_mode = 'LOCAL' } = req.body || {};
    if (!['LOCAL', 'RADIUS'].includes(auth_mode) || !uuid.test(req.params.id) || !uuid.test(nas_id) || !text(username, 64) || !/^[a-zA-Z0-9_.@-]+$/.test(username) ||
        !text(password, 128) || !text(profile_name, 100) || !text(reason, 1000) || reason.trim().length < 10) {
        return res.status(400).json({ error: 'Provide valid service/NAS IDs, username, password, profile_name and reason (10–1000 characters).' });
    }
    try {
        await withTransaction(async client => {
            const result = await client.query('SELECT s.id, s.access_type, s.status, p.speed_limit_up_down, p.is_active AS plan_active FROM subscriber_services s JOIN pricing_plans p ON p.id = s.plan_id WHERE s.id = $1 FOR UPDATE OF s', [req.params.id]);
            if (!result.rowCount) throw problem('Service not found.', 404);
            if (result.rows[0].access_type !== 'PPPOE' || result.rows[0].status !== 'DRAFT') throw problem('Only a draft PPPoE service can be configured.', 409);
            if (!result.rows[0].plan_active) throw problem('An active plan is required.', 409);
            const nas = await client.query('SELECT id, radius_enabled FROM network_access_servers WHERE id = $1 FOR SHARE', [nas_id]);
            if (!nas.rowCount) throw problem('NAS not found.', 404);
            if (auth_mode === 'RADIUS' && !nas.rows[0]?.radius_enabled) throw problem('Enable the NAS RADIUS binding first.', 409);
            await client.query(`INSERT INTO service_network_configs (service_id, nas_id, username, encrypted_password, profile_name, expected_rate, auth_mode)
                VALUES ($1, $2, $3, $4, $5, $6, $7)`, [req.params.id, nas_id, username, encryptSecret(password), profile_name, result.rows[0].speed_limit_up_down, auth_mode]);
            await audit(client, req, 'CONFIGURE_PPPOE', 'subscriber_services', req.params.id, { nas_id, username, profile_name, auth_mode, reason: reason.trim() });
        });
        return res.status(201).json({ configured: true });
    } catch (err) { return failure(res, err); }
}
async function requestServiceState(req, res) {
    const { action, reason } = req.body || {};
    if (!uuid.test(req.params.id) || !['ACTIVATE', 'SUSPEND'].includes(action) || !text(reason, 1000) || reason.trim().length < 10) {
        return res.status(400).json({ error: 'Provide service ID, ACTIVATE or SUSPEND action and reason (10–1000 characters).' });
    }
    try {
        const job = await withTransaction(async client => {
            const result = await client.query(`SELECT s.id, s.access_type, s.status FROM subscriber_services s WHERE s.id = $1 FOR UPDATE`, [req.params.id]);
            if (!result.rowCount) throw problem('Service not found.', 404);
            const service = result.rows[0];
            if (service.access_type !== 'PPPOE') throw problem('Only PPPoE service state is managed by this endpoint.', 409);
            const allowed = action === 'ACTIVATE' ? ['DRAFT', 'SUSPENDED', 'ERROR'] : ['ACTIVE', 'ERROR'];
            if (!allowed.includes(service.status)) throw problem('Service is not in a state that accepts this action.', 409);
            const cfg = await client.query('SELECT service_id FROM service_network_configs WHERE service_id = $1', [service.id]);
            if (!cfg.rowCount) throw problem('Configure the service network settings first.', 409);
            let operation = action === 'ACTIVATE' ? 'ENABLE' : 'DISABLE';
            const billing=(await client.query('SELECT enabled FROM service_billing_policies WHERE service_id=$1',[service.id])).rows[0];
            if(billing?.enabled){
                await client.query("UPDATE service_billing_policies SET manual_hold=$1,applied_mode='UNKNOWN' WHERE service_id=$2",[action==='SUSPEND',service.id]);
                if(action==='ACTIVATE'){
                    const paid=await client.query("SELECT id FROM billing_invoice_balances WHERE service_id=$1 AND outstanding_minor=0 AND period_start<=(NOW() AT TIME ZONE 'Africa/Nairobi')::date AND period_end>(NOW() AT TIME ZONE 'Africa/Nairobi')::date LIMIT 1",[service.id]);
                    if(!paid.rowCount)operation='RESTRICT';
                }
            }
            const created = await client.query(`INSERT INTO service_network_jobs (service_id, operation) VALUES ($1, $2) RETURNING id, operation, status`, [service.id, operation]);
            await client.query('UPDATE subscriber_services SET status = $1 WHERE id = $2', [action === 'ACTIVATE' ? 'PROVISIONING' : 'SUSPEND_PENDING', service.id]);
            await audit(client, req, 'REQUEST_SERVICE_' + action, 'subscriber_services', service.id, { job_id: created.rows[0].id, reason: reason.trim(), previous_status: service.status });
            return created.rows[0];
        });
        return res.status(202).json({ job });
    } catch (err) { return failure(res, err); }
}
async function getServiceNetwork(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid service ID.' });
    try {
        const config = await query(`SELECT s.id, s.status, c.nas_id, c.username, c.profile_name, c.auth_mode, c.max_sessions,
            COALESCE(b.enabled, FALSE) AS auto_billing, COALESCE(b.applied_mode, 'UNKNOWN') AS access_mode,
            COALESCE(b.manual_hold, FALSE) AS manual_hold, COALESCE(b.admin_disabled, FALSE) AS admin_disabled
            FROM subscriber_services s
            LEFT JOIN service_network_configs c ON c.service_id = s.id
            LEFT JOIN service_billing_policies b ON b.service_id = s.id WHERE s.id = $1`, [req.params.id]);
        if (!config.rowCount) return res.status(404).json({ error: 'Service not found.' });
        const jobs = await query(`SELECT id, operation, status, attempts, last_error, created_at FROM service_network_jobs
            WHERE service_id = $1 ORDER BY created_at DESC LIMIT 50`, [req.params.id]);
        return res.json({ network: config.rows[0], jobs: jobs.rows });
    } catch (err) { return failure(res, err); }
}
module.exports = { createNas, listNas, downloadSetupScript, configureService, requestServiceState, getServiceNetwork };
