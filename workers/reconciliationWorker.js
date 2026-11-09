'use strict';

/**
 * workers/reconciliationWorker.js
 *
 * Previously entirely absent — router-provisioning failures in
 * transactionProcessor.js were only logged, meaning a customer could pay
 * successfully and never receive working WiFi access if the MikroTik
 * REST call failed at that moment (router reboot, brief network blip,
 * etc.), with no automated path to recovery.
 *
 * This worker polls provisioning_queue for due PENDING jobs, retries the
 * corresponding MikroTik operation, and applies exponential backoff on
 * failure up to max_attempts, after which the job is marked
 * FAILED_PERMANENTLY for manual operator follow-up (visible via
 * GET /api/admin/provisioning-queue).
 *
 * Run as a separate long-lived process: `node workers/reconciliationWorker.js`
 */

const { query, withTransaction } = require('../db');
const { createOrUpdateMikrotikUser, removeHotspotUser, MikrotikApiError } = require('../services/mikrotikService');
const { decryptSecret } = require('../utils/crypto');
const config = require('../config/env');
const { runServiceNetworkPass } = require('./serviceNetworkWorker');
const logger = require('../utils/logger');

const BATCH_SIZE = 1; // Claim only the job about to execute, not a waiting batch.

/**
 * Exponential backoff with jitter: 30s, 60s, 120s, 240s... capped at 30 min.
 */
function computeNextAttemptDelayMs(attemptNumber) {
    const baseMs = 30000;
    const capMs = 30 * 60000;
    const exponential = Math.min(baseMs * 2 ** (attemptNumber - 1), capMs);
    const jitter = Math.random() * 0.3 * exponential;
    return Math.round(exponential + jitter);
}

async function claimDueJobs() {
    // SELECT ... FOR UPDATE SKIP LOCKED so multiple worker instances
    // (e.g. during a rolling deploy) never double-process the same job.
    return withTransaction(async (client) => {
        const dueResult = await client.query(
            `SELECT id FROM provisioning_queue
             WHERE (status = 'PENDING' AND next_attempt_at <= NOW())
                OR (status = 'PROCESSING' AND updated_at < NOW() - interval '10 minutes')
             ORDER BY next_attempt_at ASC
             LIMIT $1
             FOR UPDATE SKIP LOCKED`,
            [BATCH_SIZE]
        );

        if (dueResult.rowCount === 0) return [];

        const ids = dueResult.rows.map((r) => r.id);
        await client.query(
            `UPDATE provisioning_queue SET status = 'PROCESSING', claim_token = gen_random_uuid(), updated_at = NOW() WHERE id = ANY($1::uuid[])`,
            [ids]
        );

        const fullResult = await client.query(
            `SELECT pq.*, hu.username, hu.password AS encrypted_password, hu.profile_name, hu.transaction_id, hu.is_active, hu.expires_at, hu.purchased_duration_mins, hu.purchased_data_cap_bytes
             FROM provisioning_queue pq
             JOIN hotspot_users hu ON hu.id = pq.hotspot_user_id
             WHERE pq.id = ANY($1::uuid[])`,
            [ids]
        );

        return fullResult.rows;
    });
}

async function markJobSuccess(job) {
    await query(`UPDATE provisioning_queue SET status = 'SUCCESS', updated_at = NOW() WHERE id = $1 AND claim_token = $2`, [job.id, job.claim_token]);
}

async function markJobFailedAndReschedule(job, errorMessage) {
    const newAttempts = job.attempts + 1;

    if (newAttempts >= job.max_attempts) {
        await query(
            `UPDATE provisioning_queue
             SET status = 'FAILED_PERMANENTLY', attempts = $1, last_error = $2, updated_at = NOW()
             WHERE id = $3 AND claim_token = $4`,
            [newAttempts, errorMessage, job.id, job.claim_token]
        );
        logger.error(
            { jobId: job.id, hotspotUserId: job.hotspot_user_id, attempts: newAttempts },
            '[RECONCILIATION WORKER] Job exhausted max attempts — marked FAILED_PERMANENTLY, requires manual operator action'
        );
        return;
    }

    const delayMs = computeNextAttemptDelayMs(newAttempts);
    await query(
        `UPDATE provisioning_queue
         SET status = 'PENDING', attempts = $1, last_error = $2, next_attempt_at = NOW() + ($3 || ' milliseconds')::interval, updated_at = NOW()
         WHERE id = $4 AND claim_token = $5`,
        [newAttempts, errorMessage, delayMs, job.id, job.claim_token]
    );
    logger.warn(
        { jobId: job.id, attempts: newAttempts, retryInMs: delayMs },
        '[RECONCILIATION WORKER] Job failed, rescheduled with backoff'
    );
}

/**
 * Looks up the plan's session_duration_mins via the job's associated
 * transaction, needed to reconstruct the limit-uptime value for a
 * CREATE_OR_UPDATE retry (the original request context isn't stored on
 * the queue row itself — we derive it fresh from current DB state each
 * retry, which is also more correct if the plan was edited since).
 */
async function resolveSessionDurationMins(transactionId) {
    const result = await query(
        `SELECT pp.session_duration_mins
         FROM transactions t
         JOIN pricing_plans pp ON pp.id = t.plan_id
         WHERE t.id = $1 LIMIT 1`,
        [transactionId]
    );
    if (result.rowCount === 0) {
        throw new Error(`Could not resolve session duration for transaction_id=${transactionId}`);
    }
    return result.rows[0].session_duration_mins;
}

async function processJob(job) {
    try {
        if (job.operation === 'CREATE_OR_UPDATE') {
            if (!job.is_active || new Date(job.expires_at) <= new Date()) {
                // The voucher expired/was disabled before this retry ran —
                // no point provisioning it now.
                await markJobSuccess(job);
                return;
            }

            const plaintextPassword = decryptSecret(job.encrypted_password);
            const sessionDurationMins = job.purchased_duration_mins || await resolveSessionDurationMins(job.transaction_id);

            await createOrUpdateMikrotikUser(
                job.username,
                plaintextPassword,
                job.profile_name,
                sessionDurationMins,
                job.transaction_id,
                job.purchased_data_cap_bytes
            );

            await query(
                `UPDATE hotspot_users SET router_provisioned = TRUE, updated_at = NOW() WHERE id = $1`,
                [job.hotspot_user_id]
            );
        } else if (job.operation === 'DELETE') {
            await removeHotspotUser(job.username);
        } else {
            throw new Error(`Unknown provisioning_queue operation: ${job.operation}`);
        }

        await markJobSuccess(job);
        logger.info({ jobId: job.id, username: job.username, operation: job.operation }, '[RECONCILIATION WORKER] Job succeeded');
    } catch (err) {
        const message = err instanceof MikrotikApiError ? err.message : `Unexpected error: ${err.message}`;
        await markJobFailedAndReschedule(job, message);
    }
}

async function runReconciliationPass() {
    if (require('../utils/tenantContext').enabled() && !require('../utils/tenantContext').currentTenant()) {
        return require('../services/tenantWorkers').forEachTenant(runReconciliationPass);
    }
    try { await require('../services/serviceBilling').runServiceBillingPass(); }
    catch (_err) { logger.error('[SERVICE BILLING] Pass failed; no unverified access changes assumed.'); }
    try { await runServiceNetworkPass(); }
    catch (_err) { logger.error('[SERVICE NETWORK] Worker pass failed; pending job will retry.'); }
    let jobs;
    try {
        jobs = await claimDueJobs();
    } catch (err) {
        logger.error({ err }, '[RECONCILIATION WORKER] Failed to claim due jobs');
        return;
    }

    if (jobs.length === 0) return;

    logger.info({ count: jobs.length }, '[RECONCILIATION WORKER] Processing due jobs');

    for (const job of jobs) {
        // eslint-disable-next-line no-await-in-loop
        await processJob(job);
    }
}

function startReconciliationWorker() {
    logger.info({ intervalMs: config.workers.reconciliationIntervalMs }, '[RECONCILIATION WORKER] Starting reconciliation loop');

    runReconciliationPass().catch((err) => logger.error({ err }, '[RECONCILIATION WORKER] Initial pass failed'));

    const handle = setInterval(() => {
        runReconciliationPass().catch((err) => logger.error({ err }, '[RECONCILIATION WORKER] Pass iteration failed'));
    }, config.workers.reconciliationIntervalMs);

    return handle;
}

if (require.main === module) {
    require('../db').initializeDatabase().then(startReconciliationWorker).catch(() => { logger.error('Worker database initialization failed.'); process.exit(1); });

    process.on('SIGINT', () => process.exit(0));
    process.on('SIGTERM', () => process.exit(0));
}

module.exports = { startReconciliationWorker, runReconciliationPass, claimDueJobs, processJob };
