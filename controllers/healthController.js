'use strict';

/**
 * controllers/healthController.js
 * GET /health — used by monitoring, systemd/NSSM restart-on-failure
 * hooks, and Cloudflare Tunnel/Nginx upstream health checks.
 */

const crypto = require('crypto');
const config = require('../config/env');
const { healthCheck } = require('../db');
const { pingMikrotikRouter } = require('../services/mikrotikService');
const { collectAttention } = require('../services/opsAttention');
const { collectQueueMetrics } = require('../services/opsMetrics');
const { renderMetrics, renderGauge } = require('../utils/metrics');

async function getHealth(req, res) {
    const dbStatus = await healthCheck();

    // Router check is best-effort and does not fail the overall health
    // check — the API/portal should stay marked healthy (so payment
    // initiation keeps working) even during a transient router outage;
    // only DB connectivity is treated as a hard dependency here.
    let routerStatus = { reachable: false, error: 'not configured' };
    try {
        routerStatus = require('../utils/tenantContext').enabled() ? { reachable: null, note: 'Router health is ISP-specific.' } : await pingMikrotikRouter();
    } catch (err) {
        routerStatus = { reachable: false, error: err.message };
    }

    const overallHealthy = dbStatus.healthy;

    return res.status(overallHealthy ? 200 : 503).json({
        application: 'hotspot-billing',
        status: overallHealthy ? 'ok' : 'degraded',
        timestamp: new Date().toISOString(),
        checks: {
            database: dbStatus,
            router: routerStatus,
        },
    });
}

function presentedToken(req) {
    const header = req.get('authorization') || '';
    const bearer = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
    return bearer || req.get('x-ops-token') || '';
}

function tokenMatches(presented, expected) {
    const left = crypto.createHash('sha256').update(presented).digest();
    const right = crypto.createHash('sha256').update(expected).digest();
    return crypto.timingSafeEqual(left, right);
}

async function getAttention(req, res) {
    const expected = config.ops.healthToken;
    if (!expected) return res.status(404).json({ error: 'Not found.' });
    if (!tokenMatches(presentedToken(req), expected)) return res.status(401).json({ error: 'Unauthorized.' });
    try {
        const report = await collectAttention(config.ops.paybillReviewStaleMinutes);
        return res.status(report.attention ? 503 : 200).json(report);
    } catch (_err) {
        return res.status(503).json({ attention: true, error: 'Attention check failed.' });
    }
}

const METRIC_HELP = {
    hotspot_platform_payment_events_pending: 'Platform payment callbacks awaiting settlement.',
    hotspot_platform_notifications_queued: 'Platform notifications awaiting delivery.',
    hotspot_tenant_payment_events_pending: 'Tenant payment callbacks awaiting processing.',
    hotspot_tenant_provisioning_pending: 'Voucher provisioning jobs awaiting execution.',
    hotspot_tenant_service_jobs_pending: 'Subscriber network jobs awaiting execution.',
};

function groupSamples(samples) {
    const groups = new Map();
    for (const sample of samples) {
        if (!groups.has(sample.name)) groups.set(sample.name, []);
        groups.get(sample.name).push(sample);
    }
    return groups;
}

/**
 * GET /metrics — Prometheus text exposition. Protected by OPS_HEALTH_TOKEN
 * (Bearer, or x-ops-token). Returns 404 when no token is configured, matching
 * /health/attention, so the endpoint is never accidentally public.
 */
async function getMetrics(req, res) {
    const expected = config.ops.healthToken;
    if (!expected) return res.status(404).json({ error: 'Not found.' });
    if (!tokenMatches(presentedToken(req), expected)) return res.status(401).json({ error: 'Unauthorized.' });

    const dbStatus = await healthCheck();
    const samples = await collectQueueMetrics().catch(() => []);

    const sections = [
        renderGauge('hotspot_database_healthy', '1 when the database probe succeeded.', [
            { labels: {}, value: dbStatus.healthy ? 1 : 0 },
        ]),
    ];
    if (typeof dbStatus.latencyMs === 'number') {
        sections.push(renderGauge('hotspot_database_latency_ms', 'Database probe latency in milliseconds.', [
            { labels: {}, value: dbStatus.latencyMs },
        ]));
    }
    for (const [name, group] of groupSamples(samples)) {
        sections.push(renderGauge(name, METRIC_HELP[name] || name, group));
    }

    res.set('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    return res.status(200).send(renderMetrics(sections));
}

module.exports = { getHealth, getAttention, getMetrics };
