'use strict';

jest.mock('../db', () => ({ query: jest.fn(), withTransaction: jest.fn(), registryQuery: jest.fn(), registryTransaction: jest.fn() }));
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const config = require('../config/env');
const { query, withTransaction, registryTransaction } = require('../db');
const adminRoutes = require('../routes/adminRoutes');
const publicRoutes = require('../routes/publicRoutes');
const { renderSetupScript } = require('../services/routerSetupScript');

const auth = () => 'Bearer ' + jwt.sign({ sub: 'operator', role: 'admin' }, config.auth.jwtSecret);
function app() {
    const server = express();
    server.use(express.json());
    server.use('/admin', adminRoutes);
    server.use('/api', publicRoutes);
    return server;
}
const router = { id: '12345678-1234-4234-8234-123456789012', name: 'Main', host: 'router.example.com', port: 443, api_username: 'billing-svc' };

let client;
let registryClient;
beforeEach(() => {
    jest.resetAllMocks();
    client = { query: jest.fn() };
    registryClient = { query: jest.fn() };
    withTransaction.mockImplementation(fn => fn(client));
    registryTransaction.mockImplementation(fn => fn(registryClient));
});

test('creates a Hotspot voucher package in minutes with an optional data cap', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: 7, plan_type: 'HOTSPOT', session_duration_mins: 30, data_cap_bytes: 52428800 }] });
    const res = await request(app()).post('/admin/plans').set('Authorization', auth()).send({
        plan_name: 'KES 10 / 30 min', price_kes: 10, speed_limit_up_down: '1M/2M',
        plan_type: 'HOTSPOT', session_duration_mins: 30, data_cap_bytes: 52428800,
    });
    expect(res.status).toBe(201);
    expect(query.mock.calls[0][0]).toContain('plan_type');
    expect(query.mock.calls[0][1]).toEqual(['KES 10 / 30 min', 10, '1M/2M', 'HOTSPOT', 30, null, 52428800, null, null, true]);
});

test('creates a PPPoE subscription plan in days without voucher duration or data cap', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: 8, plan_type: 'PPPOE', billing_cycle_days: 30, session_duration_mins: null }] });
    const res = await request(app()).post('/admin/plans').set('Authorization', auth()).send({
        plan_name: 'Home 10M', price_kes: 2500, speed_limit_up_down: '5M/10M',
        plan_type: 'PPPOE', billing_cycle_days: 30,
    });
    expect(res.status).toBe(201);
    expect(query.mock.calls[0][1]).toEqual(['Home 10M', 2500, '5M/10M', 'PPPOE', null, 30, null, null, null, true]);
});

test('rejects mixed and missing type-specific plan fields', async () => {
    const base = { plan_name: 'Mixed', price_kes: 100, speed_limit_up_down: '5M/10M' };
    const cases = [
        { ...base, plan_type: 'PPPOE' },
        { ...base, plan_type: 'PPPOE', billing_cycle_days: 30, session_duration_mins: 60 },
        { ...base, plan_type: 'PPPOE', billing_cycle_days: 30, data_cap_bytes: 1000 },
        { ...base, plan_type: 'HOTSPOT', session_duration_mins: 30, billing_cycle_days: 30 },
        { ...base, plan_type: 'DHCP', session_duration_mins: 30 },
        { ...base, plan_type: 'HOTSPOT' },
    ];
    for (const body of cases) {
        const res = await request(app()).post('/admin/plans').set('Authorization', auth()).send(body);
        expect(res.status).toBe(400);
    }
    expect(query).not.toHaveBeenCalled();
});

test('plan type cannot be changed and type-specific fields are enforced on edit', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 7, plan_type: 'PPPOE', archived_at: null }] });
    const switched = await request(app()).patch('/admin/plans/7').set('Authorization', auth()).send({ plan_type: 'HOTSPOT', reason: 'Try switching plan type' });
    expect(switched.status).toBe(409);

    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 7, plan_type: 'PPPOE', archived_at: null }] });
    const voucherField = await request(app()).patch('/admin/plans/7').set('Authorization', auth()).send({ session_duration_mins: 60, reason: 'Try adding a voucher duration' });
    expect(voucherField.status).toBe(400);

    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 8, plan_type: 'HOTSPOT', archived_at: null }] });
    const cycleField = await request(app()).patch('/admin/plans/8').set('Authorization', auth()).send({ billing_cycle_days: 30, reason: 'Try adding a billing cycle' });
    expect(cycleField.status).toBe(400);
});

test('public package listing and payment initiation are restricted to Hotspot packages', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    await request(app()).get('/api/packages');
    expect(query.mock.calls[0][0]).toContain("plan_type = 'HOTSPOT'");

    query.mockResolvedValueOnce({ rowCount: 0 });
    const res = await request(app()).post('/api/payments/initiate').send({ plan_id: 8, phone: '0712345678' });
    expect(res.status).toBe(404);
    expect(query.mock.calls[1][0]).toContain("plan_type = 'HOTSPOT'");
});

test('setup script creates PPP profiles only for PPPoE plans and Hotspot profiles only for Hotspot packages', () => {
    const script = renderSetupScript({
        router,
        plans: [
            { plan_name: 'KES 10 / 30 min', speed_limit_up_down: '1M/2M', plan_type: 'HOTSPOT' },
            { plan_name: 'Home 10M', speed_limit_up_down: '5M/10M', plan_type: 'PPPOE' },
        ],
    });
    expect(script).toContain('/ppp profile add name="Home 10M" rate-limit="5M/10M"');
    expect(script).not.toContain('/ppp profile add name="KES 10 / 30 min"');
    expect(script).toContain('/ip hotspot user profile add name="KES 10 / 30 min" rate-limit="1M/2M"');
    expect(script).not.toContain('/ip hotspot user profile add name="Home 10M"');
});
