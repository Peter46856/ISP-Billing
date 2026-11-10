'use strict';

/**
 * services/opsMetrics.js
 *
 * Samples queue/backlog gauges at scrape time. Failures are reported as -1 for
 * that schema instead of failing the whole scrape, so a single broken tenant
 * does not hide every other metric.
 */

const { query, registryQuery } = require('../db');
const tenancy = require('../utils/tenantContext');
const logger = require('../utils/logger');

const PLATFORM_QUERY = `SELECT
    (SELECT count(*) FROM platform.payment_events WHERE status = 'PENDING')::int AS payment_events_pending,
    (SELECT count(*) FROM platform.notification_outbox WHERE status = 'QUEUED')::int AS notifications_queued`;

const TENANT_QUERY = `SELECT
    (SELECT count(*) FROM payment_events WHERE status = 'PENDING')::int AS payment_events_pending,
    (SELECT count(*) FROM provisioning_queue WHERE status = 'PENDING')::int AS provisioning_pending,
    (SELECT count(*) FROM service_network_jobs WHERE status = 'PENDING')::int AS service_jobs_pending`;

async function collectQueueMetrics() {
    const samples = [];

    try {
        const row = (await registryQuery(PLATFORM_QUERY)).rows[0] || {};
        samples.push({ name: 'hotspot_platform_payment_events_pending', labels: {}, value: row.payment_events_pending ?? 0 });
        samples.push({ name: 'hotspot_platform_notifications_queued', labels: {}, value: row.notifications_queued ?? 0 });
    } catch (err) {
        logger.warn({ err }, '[METRICS] Platform queue metrics unavailable');
        samples.push({ name: 'hotspot_platform_payment_events_pending', labels: {}, value: -1 });
        samples.push({ name: 'hotspot_platform_notifications_queued', labels: {}, value: -1 });
    }

    let tenants = [{ schema_name: 'public' }];
    if (tenancy.enabled()) {
        try {
            tenants = (await registryQuery(
                "SELECT schema_name FROM platform.tenants WHERE status = 'ACTIVE' ORDER BY schema_name"
            )).rows;
        } catch (err) {
            logger.warn({ err }, '[METRICS] Tenant list unavailable');
            tenants = [];
        }
    }

    for (const tenant of tenants) {
        const run = async () => (await query(TENANT_QUERY)).rows[0] || {};
        let row;
        try {
            row = tenancy.enabled()
                ? await tenancy.runWithTenant(tenant, run)
                : await run();
        } catch (err) {
            logger.warn({ err, schema: tenant.schema_name }, '[METRICS] Tenant queue metrics unavailable');
            row = { payment_events_pending: -1, provisioning_pending: -1, service_jobs_pending: -1 };
        }
        samples.push({ name: 'hotspot_tenant_payment_events_pending', labels: { schema: tenant.schema_name }, value: row.payment_events_pending ?? -1 });
        samples.push({ name: 'hotspot_tenant_provisioning_pending', labels: { schema: tenant.schema_name }, value: row.provisioning_pending ?? -1 });
        samples.push({ name: 'hotspot_tenant_service_jobs_pending', labels: { schema: tenant.schema_name }, value: row.service_jobs_pending ?? -1 });
    }

    return samples;
}

module.exports = { collectQueueMetrics };
