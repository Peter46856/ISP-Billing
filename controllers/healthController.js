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
        const report = await collectAttention();
        return res.status(report.attention ? 503 : 200).json(report);
    } catch (_err) {
        return res.status(503).json({ attention: true, error: 'Attention check failed.' });
    }
}

module.exports = { getHealth, getAttention };
