'use strict';
const { withTransaction } = require('../db');
const appConfig = require('../config/env');
const { applyPppoePolicy } = require('../services/pppoeProvisioning');

function radiusConfigured(){
    const context=require('../utils/tenantContext');
    if(!context.enabled())return appConfig.radius.bridgeToken.length>=32;
    const tenant=context.requireTenant();
    return Boolean(tenant.radius_token_hash)||(tenant.legacy_config&&appConfig.radius.bridgeToken.length>=32);
}
async function runServiceNetworkPass() {
    // Row locks span the bounded router calls. Process death releases them;
    // a command whose router result preceded a DB rollback is replayed idempotently.
    return withTransaction(async client => {
        const result = await client.query(`SELECT j.id, j.operation, j.target_mode, j.attempts, j.service_id,
            c.username, c.encrypted_password, c.profile_name, c.expected_rate, c.auth_mode, b.restricted_profile, b.restricted_rate, n.radius_enabled, n.host, n.port, n.api_username,
            n.encrypted_password AS nas_password
            FROM service_network_jobs j
            JOIN subscriber_services s ON s.id = j.service_id
            JOIN service_network_configs c ON c.service_id = s.id
            JOIN network_access_servers n ON n.id = c.nas_id
            LEFT JOIN service_billing_policies b ON b.service_id = s.id
            WHERE j.status = 'PENDING' AND j.next_attempt_at <= NOW()
            ORDER BY j.created_at LIMIT 1 FOR UPDATE OF j, s SKIP LOCKED`);
        if (!result.rowCount) return;
        const job = result.rows[0];
        let error = null;
        try {
            if (job.auth_mode === 'RADIUS' && ['ENABLE','RESTRICT'].includes(job.operation) && !radiusConfigured()) throw new Error('RADIUS HTTP bridge is not configured.');
            await applyPppoePolicy(job, job.operation);
        }
        catch (err) { error = err.message; }
        const attempts = job.attempts + 1;
        const status = error ? (attempts >= 8 ? 'FAILED' : 'PENDING') : 'SUCCESS';
        await client.query(`UPDATE service_network_jobs SET status = $1, attempts = $2,
            last_error = $3, next_attempt_at = NOW() + interval '30 seconds' WHERE id = $4`, [status, attempts, error, job.id]);
        if(!error) await client.query('UPDATE service_billing_policies SET applied_mode=$1 WHERE service_id=$2',[job.target_mode||(job.operation==='DISABLE'?'HOLD':job.operation==='RESTRICT'?'RESTRICTED':'PAID'),job.service_id]);
        if (!error || status === 'FAILED') {
            await client.query('UPDATE subscriber_services SET status = $1 WHERE id = $2',
                [error ? 'ERROR' : (job.operation === 'DISABLE' ? 'SUSPENDED' : 'ACTIVE'), job.service_id]);
            await client.query(`INSERT INTO admin_audit_log (admin_username, action, resource_type, resource_id, details_json)
                VALUES ('service-network-worker', 'APPLY_SERVICE_NETWORK', 'subscriber_services', $1, $2)`,
            [job.service_id, JSON.stringify({ job_id: job.id, operation: job.operation, status, error })]);
        }
    });
}
module.exports = { runServiceNetworkPass };
