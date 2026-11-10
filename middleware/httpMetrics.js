'use strict';

const { observeHttpRequest } = require('../utils/metrics');

/**
 * Records request count and duration for every route except the metrics
 * scrape itself. Uses `originalUrl` so path parameters are normalized before
 * becoming labels.
 */
function httpMetrics(req, res, next) {
    if (String(req.originalUrl || '').split('?')[0] === '/metrics') return next();
    const start = process.hrtime.bigint();
    res.on('finish', () => {
        const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
        try {
            observeHttpRequest({
                method: req.method,
                route: req.originalUrl,
                status: res.statusCode,
                durationMs,
            });
        } catch (_err) {
            // Metrics must never break a request.
        }
    });
    next();
}

module.exports = { httpMetrics };
