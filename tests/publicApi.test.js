'use strict';

/**
 * tests/publicApi.test.js
 * Mocks the db module so these tests run without a real PostgreSQL
 * connection, focused on route-level request/response contract testing.
 */

jest.mock('../db', () => ({
    query: jest.fn(),
    withTransaction: jest.fn(),
    healthCheck: jest.fn().mockResolvedValue({ healthy: true, latencyMs: 1 }),
}));

jest.mock('../services/mikrotikService', () => ({
    pingMikrotikRouter: jest.fn().mockResolvedValue({ reachable: false, error: 'not configured in test' }),
}));

const request = require('supertest');
const express = require('express');
const { query } = require('../db');
const publicRoutes = require('../routes/publicRoutes');

function buildTestApp() {
    const app = express();
    app.use(express.json());
    app.use('/api', publicRoutes);
    return app;
}

describe('GET /api/packages', () => {
    beforeEach(() => jest.clearAllMocks());

    test('returns active packages', async () => {
        query.mockResolvedValueOnce({
            rows: [
                { id: 1, plan_name: '1 Hour', price_kes: '20.00', speed_limit_up_down: '2M/2M', session_duration_mins: 60, data_cap_bytes: null },
            ],
        });

        const app = buildTestApp();
        const res = await request(app).get('/api/packages');

        expect(res.status).toBe(200);
        expect(res.body.packages).toHaveLength(1);
        expect(res.body.packages[0].plan_name).toBe('1 Hour');
    });

    test('returns 500 on DB failure', async () => {
        query.mockRejectedValueOnce(new Error('connection refused'));

        const app = buildTestApp();
        const res = await request(app).get('/api/packages');

        expect(res.status).toBe(500);
        expect(res.body.error).toBeDefined();
    });
});

describe('POST /api/payments/initiate', () => {
    beforeEach(() => jest.clearAllMocks());

    test('rejects missing plan_id', async () => {
        const app = buildTestApp();
        const res = await request(app).post('/api/payments/initiate').send({ phone: '0712345678' });
        expect(res.status).toBe(400);
    });

    test('rejects invalid phone number', async () => {
        const app = buildTestApp();
        const res = await request(app).post('/api/payments/initiate').send({ plan_id: 1, phone: 'not-a-phone' });
        expect(res.status).toBe(400);
    });

    test('rejects when plan does not exist or is inactive', async () => {
        query.mockResolvedValueOnce({ rowCount: 0, rows: [] });

        const app = buildTestApp();
        const res = await request(app).post('/api/payments/initiate').send({ plan_id: 999, phone: '0712345678' });

        expect(res.status).toBe(404);
    });
});

describe('GET /api/status/:checkoutRequestId', () => {
    beforeEach(() => jest.clearAllMocks());

    test('returns 404 for unknown reference', async () => {
        query.mockResolvedValueOnce({ rowCount: 0, rows: [] });

        const app = buildTestApp();
        const res = await request(app).get('/api/status/unknown-ref-123');

        expect(res.status).toBe(404);
    });

    test('returns PENDING status without exposing credentials', async () => {
        query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'tx-1', status: 'PENDING' }] });

        const app = buildTestApp();
        const res = await request(app).get('/api/status/ws_CO_123');

        expect(res.status).toBe(200);
        expect(res.body.status).toBe('PENDING');
        expect(res.body.password).toBeUndefined();
    });
});

describe('Provisioning status', () => {
    test('keeps paid customers polling until the router is provisioned', async () => {
        query.mockReset();
        query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'tx', status: 'SUCCESS' }] })
            .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'voucher', router_provisioned: false }] });
        const res = await request(buildTestApp()).get('/api/status/checkout');
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ status: 'PENDING', payment_status: 'SUCCESS' });
        expect(query).toHaveBeenCalledTimes(2);
    });
});
