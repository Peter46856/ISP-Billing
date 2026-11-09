'use strict';

const { query, registryQuery } = require('../db');
const { enabled, runWithTenant } = require('../utils/tenantContext');

function emptyReport() {
    return {
        attention: false,
        paymentEventsInReview: 0,
        provisioningFailed: 0,
        networkJobsFailed: 0,
    };
}

function addCounts(report, counts) {
    report.paymentEventsInReview += counts.paymentEventsInReview;
    report.provisioningFailed += counts.provisioningFailed;
    report.networkJobsFailed += counts.networkJobsFailed;
    report.attention = report.paymentEventsInReview + report.provisioningFailed + report.networkJobsFailed > 0;
    return report;
}

async function countCurrentSchema() {
    const review = await query("SELECT COUNT(*)::int AS count FROM payment_events WHERE status = 'REVIEW'");
    const provisioning = await query("SELECT COUNT(*)::int AS count FROM provisioning_queue WHERE status = 'FAILED_PERMANENTLY'");
    const network = await query("SELECT COUNT(*)::int AS count FROM service_network_jobs WHERE status = 'FAILED'");
    return {
        paymentEventsInReview: review.rows[0].count,
        provisioningFailed: provisioning.rows[0].count,
        networkJobsFailed: network.rows[0].count,
    };
}

async function collectAttention() {
    if (!enabled()) return addCounts(emptyReport(), await countCurrentSchema());
    const tenants = await registryQuery(
        "SELECT id, slug, name, schema_name, legacy_config, radius_token_hash FROM platform.tenants WHERE status IN ('ACTIVE', 'SUSPENDED') ORDER BY id"
    );
    const report = emptyReport();
    for (const tenant of tenants.rows) {
        addCounts(report, await runWithTenant(tenant, countCurrentSchema));
    }
    return report;
}

module.exports = { collectAttention };
