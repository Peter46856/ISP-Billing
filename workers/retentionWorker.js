'use strict';

/**
 * workers/retentionWorker.js
 *
 * Operational data lifecycle. Deletes only terminal rows (processed events,
 * sent notifications, finished jobs) older than the configured window. Pending
 * or in-flight rows are never touched, and a window of 0 disables that delete.
 *
 * Audit logs default to "keep forever"; set RETENTION_AUDIT_LOG_DAYS to a
 * positive number only if your own retention policy requires it.
 */

const config = require('../config/env');
const { withTransaction, registryTransaction } = require('../db');
const { forEachTenant } = require('../services/tenantWorkers');
const logger = require('../utils/logger');

const TABLE_NAME = /^(?:[a-z_][a-z0-9_]*\.)?[a-z_][a-z0-9_]*$/;

function positiveInt(value, fallback) {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

async function tableExists(client, table) {
    if (!TABLE_NAME.test(table)) throw new Error(`Unsafe table name: ${table}`);
    const result = await client.query('SELECT to_regclass($1) AS name', [table]);
    return Boolean(result.rows[0]?.name);
}

async function deleteTerminal(client, { table, statuses, days, batchSize, ageColumn = 'created_at' }) {
    if (!days || days <= 0) return 0;
    if (!TABLE_NAME.test(table)) throw new Error(`Unsafe table name: ${table}`);
    if (!/^[a-z_][a-z0-9_]*$/.test(ageColumn)) throw new Error(`Unsafe column name: ${ageColumn}`);
    if (!await tableExists(client, table)) return 0;

    const result = await client.query(
        `DELETE FROM ${table} WHERE ctid IN (
            SELECT ctid FROM ${table}
            WHERE status = ANY($1::text[])
              AND ${ageColumn} < NOW() - ($2::int * interval '1 day')
            LIMIT $3
        )`,
        [statuses, days, batchSize]
    );
    return result.rowCount;
}

async function deleteByAge(client, { table, days, batchSize, ageColumn = 'created_at' }) {
    if (!days || days <= 0) return 0;
    if (!TABLE_NAME.test(table)) throw new Error(`Unsafe table name: ${table}`);
    if (!/^[a-z_][a-z0-9_]*$/.test(ageColumn)) throw new Error(`Unsafe column name: ${ageColumn}`);
    if (!await tableExists(client, table)) return 0;

    const result = await client.query(
        `DELETE FROM ${table} WHERE ctid IN (
            SELECT ctid FROM ${table}
            WHERE ${ageColumn} < NOW() - ($1::int * interval '1 day')
            LIMIT $2
        )`,
        [days, batchSize]
    );
    return result.rowCount;
}

async function runTenantRetention() {
    const { paymentEventDays, statusCheckDays, serviceNetworkJobDays, notificationDays, auditLogDays } = config.retention;
    const batchSize = positiveInt(config.retention.batchSize, 5000);
    return withTransaction(async (client) => {
        const deleted = {};
        deleted.payment_events = await deleteTerminal(client, {
            table: 'payment_events', statuses: ['PROCESSED', 'DISMISSED'], days: paymentEventDays, batchSize,
        });
        deleted.payment_status_checks = await deleteTerminal(client, {
            table: 'payment_status_checks', statuses: ['OBSERVED', 'ERROR'], days: statusCheckDays, batchSize,
        });
        deleted.service_network_jobs = await deleteTerminal(client, {
            table: 'service_network_jobs', statuses: ['SUCCESS', 'FAILED'], days: serviceNetworkJobDays, batchSize,
        });
        deleted.provisioning_queue = await deleteTerminal(client, {
            table: 'provisioning_queue', statuses: ['SUCCESS', 'FAILED_PERMANENTLY'], days: serviceNetworkJobDays, batchSize,
        });
        deleted.subscriber_notifications = await deleteTerminal(client, {
            table: 'subscriber_notifications', statuses: ['SENT', 'FAILED', 'CANCELLED'], days: notificationDays, batchSize,
        });
        if (auditLogDays > 0) {
            deleted.admin_audit_log = await deleteByAge(client, {
                table: 'admin_audit_log', days: auditLogDays, batchSize,
            });
        }
        return deleted;
    });
}

async function runPlatformRetention() {
    const { paymentEventDays, notificationDays, acsActionDays, auditLogDays } = config.retention;
    const batchSize = positiveInt(config.retention.batchSize, 5000);
    return registryTransaction(async (client) => {
        const deleted = {};
        deleted.payment_events = await deleteTerminal(client, {
            table: 'platform.payment_events', statuses: ['PROCESSED'], days: paymentEventDays, batchSize,
        });
        deleted.notification_outbox = await deleteTerminal(client, {
            table: 'platform.notification_outbox', statuses: ['SENT', 'FAILED', 'SKIPPED'], days: notificationDays, batchSize,
        });
        deleted.acs_actions = await deleteTerminal(client, {
            table: 'platform.acs_actions', statuses: ['COMPLETED', 'FAILED'], days: acsActionDays, batchSize,
        });
        if (auditLogDays > 0) {
            deleted.audit_log = await deleteByAge(client, {
                table: 'platform.audit_log', days: auditLogDays, batchSize,
            });
        }
        return deleted;
    });
}

const EMPTY = (counts) => Object.values(counts).reduce((sum, value) => sum + value, 0);

async function runRetentionPass() {
    let total = 0;
    let failures = 0;

    await forEachTenant(async () => {
        const deleted = await runTenantRetention();
        const count = EMPTY(deleted);
        total += count;
        if (count) logger.info({ deleted }, '[RETENTION] Purged terminal tenant rows');
    }).catch((err) => {
        failures += 1;
        logger.error({ err }, '[RETENTION] Tenant retention pass failed');
    });

    try {
        const deleted = await runPlatformRetention();
        const count = EMPTY(deleted);
        total += count;
        if (count) logger.info({ deleted }, '[RETENTION] Purged terminal platform rows');
    } catch (err) {
        failures += 1;
        logger.error({ err }, '[RETENTION] Platform retention pass failed');
    }

    return { total, failures };
}

function startRetentionWorker() {
    let running = false;
    const tick = async () => {
        if (running) return;
        running = true;
        try {
            await runRetentionPass();
        } catch (err) {
            logger.error({ err }, '[RETENTION] Worker pass failed');
        } finally {
            running = false;
        }
    };
    tick();
    return setInterval(tick, Math.max(60000, positiveInt(config.retention.intervalMs, 3600000)));
}

if (require.main === module) {
    require('../db').initializeDatabase()
        .then(startRetentionWorker)
        .catch((err) => { logger.error({ err }, '[RETENTION] Worker startup failed'); process.exit(1); });
    process.on('SIGINT', () => process.exit(0));
    process.on('SIGTERM', () => process.exit(0));
}

module.exports = {
    runRetentionPass,
    runTenantRetention,
    runPlatformRetention,
    startRetentionWorker,
    deleteTerminal,
    deleteByAge,
};
