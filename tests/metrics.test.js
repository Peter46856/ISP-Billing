'use strict';

jest.mock('../config/env', () => ({ ops: { healthToken: 'metrics-token' } }));
jest.mock('../db', () => ({
    healthCheck: jest.fn().mockResolvedValue({ healthy: true, latencyMs: 3 }),
}));
jest.mock('../services/opsAttention', () => ({ collectAttention: jest.fn() }));
jest.mock('../services/mikrotikService', () => ({ pingMikrotikRouter: jest.fn() }));
jest.mock('../services/opsMetrics', () => ({
    collectQueueMetrics: jest.fn().mockResolvedValue([
        { name: 'hotspot_tenant_payment_events_pending', labels: { schema: 'public' }, value: 4 },
    ]),
}));

const express = require('express');
const request = require('supertest');
const config = require('../config/env');
const { healthCheck } = require('../db');
const { collectQueueMetrics } = require('../services/opsMetrics');
const { getMetrics } = require('../controllers/healthController');
const {
    normalizeRoute,
    observeHttpRequest,
    renderMetrics,
    renderGauge,
    resetMetrics,
} = require('../utils/metrics');

function app() {
    const server = express();
    server.get('/metrics', getMetrics);
    return server;
}

beforeEach(() => {
    jest.clearAllMocks();
    resetMetrics();
    config.ops.healthToken = 'metrics-token';
    healthCheck.mockResolvedValue({ healthy: true, latencyMs: 3 });
    collectQueueMetrics.mockResolvedValue([
        { name: 'hotspot_tenant_payment_events_pending', labels: { schema: 'public' }, value: 4 },
    ]);
});

describe('route normalization', () => {
    test('replaces ids and numbers so labels stay bounded', () => {
        expect(normalizeRoute('/api/status/8f1c2c9a-1234-4abc-9def-0123456789ab'))
            .toBe('/api/status/:id');
        expect(normalizeRoute('/api/admin/transactions?status=PENDING')).toBe('/api/admin/transactions');
        expect(normalizeRoute('/api/packages/42')).toBe('/api/packages/:n');
        expect(normalizeRoute('')).toBe('/');
    });
});

describe('prometheus rendering', () => {
    test('renders counters, cumulative histogram buckets and process metrics', () => {
        observeHttpRequest({ method: 'get', route: '/api/packages', status: 200, durationMs: 3 });
        observeHttpRequest({ method: 'get', route: '/api/packages', status: 200, durationMs: 20 });
        observeHttpRequest({ method: 'get', route: '/api/packages', status: 500, durationMs: 20000 });

        const body = renderMetrics();
        expect(body).toContain('hotspot_http_requests_total{method="GET",route="/api/packages",status="200"} 2');
        expect(body).toContain('hotspot_http_requests_total{method="GET",route="/api/packages",status="500"} 1');
        expect(body).toContain('hotspot_http_request_duration_ms_bucket{method="GET",route="/api/packages",le="5"} 1');
        expect(body).toContain('hotspot_http_request_duration_ms_bucket{method="GET",route="/api/packages",le="25"} 2');
        expect(body).toContain('hotspot_http_request_duration_ms_bucket{method="GET",route="/api/packages",le="+Inf"} 3');
        expect(body).toContain('hotspot_http_request_duration_ms_count{method="GET",route="/api/packages"} 3');
        expect(body).toContain('hotspot_process_uptime_seconds');
    });

    test('escapes label values and renders gauges', () => {
        const body = renderGauge('hotspot_test', 'test gauge', [{ labels: { note: 'a"b\\c' }, value: 1 }]);
        expect(body).toContain('note="a\\"b\\\\c"');
    });
});

describe('GET /metrics', () => {
    test('is hidden when no ops token is configured', async () => {
        config.ops.healthToken = '';
        const response = await request(app()).get('/metrics');
        expect(response.status).toBe(404);
    });

    test('rejects a missing or wrong token', async () => {
        expect((await request(app()).get('/metrics')).status).toBe(401);
        expect((await request(app()).get('/metrics').set('Authorization', 'Bearer nope')).status).toBe(401);
    });

    test('returns Prometheus text with database and queue gauges', async () => {
        const response = await request(app()).get('/metrics').set('Authorization', 'Bearer metrics-token');
        expect(response.status).toBe(200);
        expect(response.headers['content-type']).toContain('text/plain');
        expect(response.text).toContain('hotspot_database_healthy 1');
        expect(response.text).toContain('hotspot_database_latency_ms 3');
        expect(response.text).toContain('hotspot_tenant_payment_events_pending{schema="public"} 4');
    });
});
