'use strict';

/**
 * workers/expiryWorker.js
 *
 * Previously entirely absent — expired vouchers were never disabled or
 * removed from the router, meaning a customer's session would only stop
 * working once RouterOS's own limit-uptime kicked in (correct for
 * bandwidth/session cutoff), but the hotspot_users row and the router
 * user object would remain forever, silently accumulating stale
 * accounts and making the voucher pool state drift from actual router
 * state.
 *
 * This worker runs on an interval (config.workers.expirySweepIntervalMs)
 * and:
 *   1. Finds hotspot_users rows past expires_at that are still is_active.
 *   2. Disconnects any live session for that user on the router.
 *   3. Removes the user object from RouterOS.
 *   4. Marks the row is_active = FALSE, disabled_at = NOW() in Postgres.
 *
 * Router failures here are also enqueued into provisioning_queue (as a
 * DELETE operation) so a temporarily-unreachable router doesn't
 * permanently leave a ghost user active on it.
 *
 * Run as a separate long-lived process: `node workers/expiryWorker.js`
 * (see ecosystem.config.js / systemd unit in the deployment guide).
 */

const { query } = require('../db');
const { disconnectActiveSession, removeHotspotUser, MikrotikApiError } = require('../services/mikrotikService');
const config = require('../config/env');
const logger = require('../utils/logger');

const BATCH_SIZE = 50;

async function enqueueDeletionRetry(hotspotUserId, errorMessage) {
    try {
        await query(
            `INSERT INTO provisioning_queue (hotspot_user_id, operation, status, max_attempts, last_error, next_attempt_at)
             VALUES ($1, 'DELETE', 'PENDING', $2, $3, NOW() + interval '30 seconds')`,
            [hotspotUserId, config.workers.reconciliationMaxAttempts, errorMessage]
        );
    } catch (err) {
        logger.error({ err, hotspotUserId }, '[EXPIRY WORKER] Failed to enqueue deletion retry');
    }
}

async function processExpiredUser(user) {
    try {
        await disconnectActiveSession(user.username);
    } catch (err) {
        // Non-fatal: proceed to deletion even if the active-session lookup
        // itself failed (e.g. user was never actually connected).
        logger.warn({ err, username: user.username }, '[EXPIRY WORKER] Could not disconnect active session (continuing to removal)');
    }

    try {
        await removeHotspotUser(user.username);

        await query(
            `UPDATE hotspot_users SET is_active = FALSE, disabled_at = NOW(), updated_at = NOW() WHERE id = $1`,
            [user.id]
        );

        logger.info({ username: user.username, hotspotUserId: user.id }, '[EXPIRY WORKER] Expired voucher disabled and removed from router');
    } catch (err) {
        const message = err instanceof MikrotikApiError ? err.message : `Unexpected error: ${err.message}`;
        logger.error({ err, username: user.username }, '[EXPIRY WORKER] Router removal failed, enqueueing retry');

        // Still mark inactive in our DB immediately — the billing/portal
        // side must treat this voucher as expired regardless of router
        // state, since expires_at has genuinely passed. The router-side
        // cleanup is retried separately via the queue.
        await query(
            `UPDATE hotspot_users SET is_active = FALSE, disabled_at = NOW(), updated_at = NOW() WHERE id = $1`,
            [user.id]
        );

        await enqueueDeletionRetry(user.id, message);
    }
}

/**
 * Marks PENDING transactions older than the configured timeout as
 * TIMEOUT. Protects against a callback that never arrives (STK push
 * abandoned by the user, aggregator webhook lost) leaving the row
 * PENDING forever and the portal's poll loop spinning until its own
 * client-side timeout. Uses idx_transactions_pending_created_at (Part 1).
 */
async function sweepStalePendingTransactions() {
    try {
        const result = await query(
            `UPDATE transactions
             SET status = 'TIMEOUT', updated_at = NOW()
             WHERE status = 'PENDING'
               AND created_at < NOW() - ($1 || ' minutes')::interval
             RETURNING id`,
            [config.workers.pendingTransactionTimeoutMins]
        );

        if (result.rowCount > 0) {
            logger.info({ count: result.rowCount }, '[EXPIRY WORKER] Marked stale PENDING transactions as TIMEOUT');
        }
    } catch (err) {
        logger.error({ err }, '[EXPIRY WORKER] Failed to sweep stale pending transactions');
    }
}

async function runExpirySweep() {
    if (require('../utils/tenantContext').enabled() && !require('../utils/tenantContext').currentTenant()) {
        return require('../services/tenantWorkers').forEachTenant(runExpirySweep);
    }
    await sweepStalePendingTransactions();

    let expiredUsers;
    try {
        const result = await query(
            `SELECT id, username FROM hotspot_users
             WHERE is_active = TRUE AND expires_at < NOW()
             ORDER BY expires_at ASC
             LIMIT $1`,
            [BATCH_SIZE]
        );
        expiredUsers = result.rows;
    } catch (err) {
        logger.error({ err }, '[EXPIRY WORKER] Failed to query expired users');
        return;
    }

    if (expiredUsers.length === 0) {
        return;
    }

    logger.info({ count: expiredUsers.length }, '[EXPIRY WORKER] Processing expired vouchers');

    for (const user of expiredUsers) {
        // Sequential, not parallel: avoids hammering the router with a
        // burst of concurrent REST calls if many vouchers expire at once.
        // eslint-disable-next-line no-await-in-loop
        await processExpiredUser(user);
    }
}

function startExpiryWorker() {
    logger.info({ intervalMs: config.workers.expirySweepIntervalMs }, '[EXPIRY WORKER] Starting expiry sweep loop');

    runExpirySweep().catch((err) => logger.error({ err }, '[EXPIRY WORKER] Initial sweep failed'));

    const handle = setInterval(() => {
        runExpirySweep().catch((err) => logger.error({ err }, '[EXPIRY WORKER] Sweep iteration failed'));
    }, config.workers.expirySweepIntervalMs);

    return handle;
}

// Allow this file to run standalone (`node workers/expiryWorker.js`) OR
// be imported and started from server.js in a single-process deployment.
if (require.main === module) {
    require('../db').initializeDatabase().then(startExpiryWorker).catch(() => { logger.error('Worker database initialization failed.'); process.exit(1); });

    process.on('SIGINT', () => process.exit(0));
    process.on('SIGTERM', () => process.exit(0));
}

module.exports = { startExpiryWorker, runExpirySweep };
