'use strict';

const { query, registryQuery } = require('../db');
const { enabled, runWithTenant } = require('../utils/tenantContext');
const { countStaleReview } = require('./paybillQueue');

function emptyReport() {
    return {
        attention: false,
        paymentEventsInReview: 0,
        provisioningFailed: 0,
        networkJobsFailed: 0,
        paybillReviewStale: 0,
    };
}

function refreshAttention(report) {
    report.attention = report.paymentEventsInReview + report.provisioningFailed +
        report.networkJobsFailed + report.paybillReviewStale > 0;
    return report;
}

function addCounts(report, counts) {
    report.paymentEventsInReview += counts.paymentEventsInReview;
    report.provisioningFailed += counts.provisioningFailed;
    report.networkJobsFailed += counts.networkJobsFailed;
    report.paybillReviewStale += counts.paybillReviewStale;
    return refreshAttention(report);
}

async function countCurrentSchema(staleMinutes) {
    const review = await query("SELECT COUNT(*)::int AS count FROM payment_events WHERE status = 'REVIEW'");
    const provisioning = await query("SELECT COUNT(*)::int AS count FROM provisioning_queue WHERE status = 'FAILED_PERMANENTLY'");
    const network = await query("SELECT COUNT(*)::int AS count FROM service_network_jobs WHERE status = 'FAILED'");
    return {
        paymentEventsInReview: review.rows[0].count,
        provisioningFailed: provisioning.rows[0].count,
        networkJobsFailed: network.rows[0].count,
        paybillReviewStale: await countStaleReview(staleMinutes),
    };
}

async function collectAttention(staleMinutes = 60) {
    if (!enabled()) return addCounts(emptyReport(), await countCurrentSchema(staleMinutes));
    const tenants = await registryQuery(
        "SELECT id, slug, name, schema_name, legacy_config, radius_token_hash FROM platform.tenants WHERE status IN ('ACTIVE', 'SUSPENDED') ORDER BY id"
    );
    const report = emptyReport();
    for (const tenant of tenants.rows) {
        addCounts(report, await runWithTenant(tenant, () => countCurrentSchema(staleMinutes)));
    }
    return report;
}

module.exports = { collectAttention };
