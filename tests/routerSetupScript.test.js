'use strict';
jest.mock('../db', () => ({ query: jest.fn(), withTransaction: jest.fn() }));
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const config = require('../config/env');
const { query } = require('../db');
const { renderSetupScript } = require('../services/routerSetupScript');
const routes = require('../routes/adminRoutes');

const id = '12345678-1234-4234-8234-123456789012';
const auth = () => 'Bearer ' + jwt.sign({ sub: 'operator', role: 'admin' }, config.auth.jwtSecret);
const router = {
    id,
    name: 'Main router',
    host: '192.168.88.1',
    port: 8443,
    api_username: 'billing-svc',
    // The renderer must never read or emit this column.
    encrypted_password: 'stored-secret-must-not-appear',
};
const plans = [
    { plan_name: 'Home 10M', speed_limit_up_down: '5M/10M' },
    { plan_name: 'Home 20M', speed_limit_up_down: '10M/20M' },
];
function app() { const server = express(); server.use(express.json()); server.use('/admin', routes); return server; }

beforeEach(() => jest.resetAllMocks());

test('renders PPP and Hotspot profiles from active plans', () => {
    const script = renderSetupScript({ router, plans, generatedAt: new Date('2026-11-11T00:00:00.000Z') });
    expect(script).toContain('/ppp profile add name="Home 10M" rate-limit="5M/10M"');
    expect(script).toContain('/ppp profile add name="Home 20M" rate-limit="10M/20M"');
    expect(script).toContain('/ip hotspot user profile add name="Home 10M" rate-limit="5M/10M"');
    expect(script).toContain('Generated: 2026-11-11T00:00:00.000Z');
});

test('never emits the stored router password and uses operator placeholders', () => {
    const script = renderSetupScript({ router, plans });
    expect(script).not.toContain(router.encrypted_password);
    expect(script).toContain('REPLACE_WITH_A_STRONG_UNIQUE_PASSWORD');
    expect(script).toContain('REPLACE_WITH_BILLING_SERVER_IP/32');
    expect(script).toContain('REPLACE_WITH_BILLING_PORTAL_IP');
    expect(script).toContain(':local apiUsername "billing-svc"');
});

test('uses the configured API source and portal address', () => {
    const script = renderSetupScript({
        router,
        plans,
        apiAllowedSource: '203.0.113.10/32',
        publicBaseUrl: 'https://203.0.113.20:8443',
    });
    expect(script).toContain(':local apiSource "203.0.113.10/32"');
    expect(script).toContain(':local portalIp "203.0.113.20"');
    expect(script).toContain(':local portalHost "203.0.113.20"');
    expect(script).toContain('dst-address=$portalIp protocol=tcp dst-port=443 action=accept');
});

test('keeps a DNS portal host out of the address list while keeping the walled garden', () => {
    const script = renderSetupScript({ router, plans, publicBaseUrl: 'https://billing.example.com' });
    expect(script).toContain(':local portalHost "billing.example.com"');
    expect(script).toContain(':local portalIp "REPLACE_WITH_BILLING_PORTAL_IP"');
    expect(script).toContain('/ip hotspot walled-garden add dst-host=$portalHost action=allow');
});

test('skips plans with an invalid rate but names them in the script', () => {
    const script = renderSetupScript({
        router,
        plans: [...plans, { plan_name: 'Broken plan', speed_limit_up_down: 'fast' }],
    });
    expect(script).not.toContain('/ppp profile add name="Broken plan"');
    expect(script).toContain('# Skipped plans with an invalid rate string: Broken plan');
});

test('renders enabled restricted profiles and falls back to the renewal default', () => {
    const withPolicy = renderSetupScript({
        router,
        plans,
        restrictedProfiles: [
            { restricted_profile: 'billing-renewal', restricted_rate: '128k/128k' },
            { restricted_profile: 'renewal-slow', restricted_rate: '64k/64k' },
        ],
    });
    expect(withPolicy).toContain('/ppp profile add name="billing-renewal" rate-limit="128k/128k"');
    expect(withPolicy).toContain('/ppp profile add name="renewal-slow" rate-limit="64k/64k"');
    const fallback = renderSetupScript({ router, plans });
    expect(fallback).toContain('/ppp profile add name="billing-renewal" rate-limit="128k/128k"');
});

test('escapes quotes and line breaks in generated profile names', () => {
    const script = renderSetupScript({
        router: { ...router, name: 'Main "edge"\nrouter' },
        plans: [{ plan_name: 'Home "10M"\nFast', speed_limit_up_down: '5M/10M' }],
    });
    expect(script).toContain('name="Home \\"10M\\" Fast"');
    expect(script).toContain('comment="Billing plan: Home \\"10M\\" Fast"');
    expect(script).toMatch(/# Router: {4}Main "edge" router/);
});

test('the API returns the script as an attachment without exposing credentials', async () => {
    query.mockResolvedValueOnce({ rowCount: 1, rows: [router] })
        .mockResolvedValueOnce({ rows: plans })
        .mockResolvedValueOnce({ rows: [{ restricted_profile: 'renewal-slow', restricted_rate: '64k/64k' }] });
    const res = await request(app()).get(`/admin/routers/${id}/setup.rsc`).set('Authorization', auth());
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.headers['content-disposition']).toContain('attachment; filename="hotspot-billing-Main-router.rsc"');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.text).toContain('/ppp profile add name="Home 10M"');
    expect(res.text).toContain('/ppp profile add name="renewal-slow"');
    expect(res.text).not.toContain(router.encrypted_password);
});

test('the API rejects invalid router IDs and missing routers', async () => {
    const invalid = await request(app()).get('/admin/routers/not-a-uuid/setup.rsc').set('Authorization', auth());
    expect(invalid.status).toBe(400);
    expect(query).not.toHaveBeenCalled();
    query.mockResolvedValueOnce({ rowCount: 0, rows: [] });
    const missing = await request(app()).get(`/admin/routers/${id}/setup.rsc`).set('Authorization', auth());
    expect(missing.status).toBe(404);
});
