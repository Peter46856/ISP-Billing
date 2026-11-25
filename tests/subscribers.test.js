'use strict';
jest.mock('../db', () => ({ query: jest.fn(), withTransaction: jest.fn() }));
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const config = require('../config/env');
const { decryptSecret } = require('../utils/crypto');
const { query, withTransaction } = require('../db');
const routes = require('../routes/adminRoutes');
const id = '12345678-1234-4234-8234-123456789012';
const voucherId = '12345678-1234-4234-8234-123456789013';
let client;
const auth = () => 'Bearer ' + jwt.sign({ sub: 'operator', role: 'admin' }, config.auth.jwtSecret);
function app() { const app = express(); app.use(express.json()); app.use('/admin', routes); return app; }
beforeEach(() => {
    jest.resetAllMocks();
    client = { query: jest.fn() };
    withTransaction.mockImplementation(fn => fn(client));
});
const serviceId = '12345678-1234-4234-8234-123456789014';
function mockOnboarding({ access = 'PPPOE', planName = 'Home 10M', price = '1500.00', account = 'P0000000001' } = {}) {
    client.query.mockImplementation(async (sql, params = []) => {
        if (sql.includes('INSERT INTO subscribers')) return { rows: [{ id }] };
        if (sql.includes('SELECT id, plan_name, speed_limit_up_down, price_kes')) {
            return { rowCount: 1, rows: [{ id: 1, plan_name: planName, speed_limit_up_down: '5M/10M', price_kes: price }] };
        }
        if (sql.includes('INSERT INTO subscriber_services')) {
            return { rows: [{ id: serviceId, billing_account: account, status: 'DRAFT', access_type: access }] };
        }
        if (sql.includes('SELECT id, radius_enabled')) return { rowCount: 1, rows: [{ id, radius_enabled: false }] };
        if (sql.includes('SELECT (CURRENT_TIMESTAMP AT TIME ZONE')) return { rows: [{ today: '2026-11-11', ends: '2026-12-11' }] };
        if (sql.includes('SELECT * FROM billing_invoices WHERE request_key')) return { rowCount: 0 };
        if (sql.includes('SELECT id FROM billing_invoices WHERE service_id')) return { rowCount: 0 };
        if (sql.includes('SELECT id, subscriber_id FROM subscriber_services')) return { rowCount: 1, rows: [{ id: serviceId, subscriber_id: id }] };
        if (sql.includes('INSERT INTO billing_invoices')) {
            return { rows: [{
                id: '12345678-1234-4234-8234-123456789015', invoice_number: 7,
                period_start: '2026-11-11', period_end: '2026-12-11', total_minor: '150000', outstanding_minor: '150000',
            }] };
        }
        if (sql.includes('INSERT INTO service_network_jobs')) {
            return { rows: [{ id: 'job', operation: params[1], target_mode: params[2], status: 'PENDING' }] };
        }
        return {};
    });
}
test('subscriber creation normalizes phone and audits without treating phone as identity', async () => {
    client.query.mockResolvedValueOnce({ rows: [{ id }] }).mockResolvedValueOnce({});
    const res = await request(app()).post('/admin/subscribers').set('Authorization', auth()).send({ external_reference: ' customer-1 ', display_name: ' Example ', phone: '0712345678' });
    expect(res.status).toBe(201);
    const params = client.query.mock.calls[0][1];
    expect(params.slice(0, 4)).toEqual(['customer-1', 'Example', '254712345678', null]);
    expect(params.slice(4, 9)).toEqual([null, null, null, null, null]);
    expect(params[9]).toBe('ACTIVE');
    expect(params[10]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(client.query.mock.calls[1][1][1]).toBe('CREATE_SUBSCRIBER');
    expect(client.query).toHaveBeenCalledTimes(2);
});
test.each([
    { external_reference: 'x', display_name: 'Example', phone: 'bad' },
    { external_reference: ' ', display_name: 'Example', phone: '0712345678' },
    { external_reference: 'x', display_name: 'Example', phone: '0712345678', email: 'invalid' },
])('rejects invalid subscriber input %p', async body => {
    expect((await request(app()).post('/admin/subscribers').set('Authorization', auth()).send(body)).status).toBe(400);
    expect(withTransaction).not.toHaveBeenCalled();
});
test('duplicate external references return conflict', async () => {
    client.query.mockRejectedValueOnce(Object.assign(new Error('duplicate'), { code: '23505' }));
    const res = await request(app()).post('/admin/subscribers').set('Authorization', auth()).send({ external_reference: 'existing', display_name: 'Example', phone: '0712345678' });
    expect(res.status).toBe(409);
});
test('audit failure prevents subscriber creation from reporting success', async () => {
    client.query.mockResolvedValueOnce({ rows: [{ id }] }).mockRejectedValueOnce(new Error('audit unavailable'));
    const res = await request(app()).post('/admin/subscribers').set('Authorization', auth()).send({ external_reference: 'x', display_name: 'Example', phone: '0712345678' });
    expect(res.status).toBe(500);
});
test('onboarding creates the subscriber, plan, permanent account, PPPoE login and first invoice atomically', async () => {
    mockOnboarding();
    const res = await request(app()).post('/admin/subscribers').set('Authorization', auth()).send({
        external_reference: 'customer-1', display_name: 'Alice', phone: '0712345678',
        plan_id: 1, access_type: 'PPPOE', nas_id: id, password: 'access-secret',
    });
    expect(res.status).toBe(201);
    expect(res.body.service.billing_account).toBe('P0000000001');
    expect(res.body.network).toEqual({
        nas_id: id, username: 'P0000000001', profile_name: 'Home 10M', auth_mode: 'LOCAL',
    });
    expect(res.body.invoice.total_minor).toBe('150000');
    const serviceInsert = client.query.mock.calls.find(call => call[0].includes('INSERT INTO subscriber_services'));
    expect(serviceInsert[1]).toEqual([id, expect.any(String), 'PPPOE', 1]);
    const networkInsert = client.query.mock.calls.find(call => call[0].includes('INSERT INTO service_network_configs'));
    expect(networkInsert[1][2]).toBe('P0000000001');
    expect(decryptSecret(networkInsert[1][3])).toBe('access-secret');
    const invoiceInsert = client.query.mock.calls.find(call => call[0].includes('INSERT INTO billing_invoices'));
    expect(invoiceInsert[1][2]).toBe('onboard:' + serviceId);
    expect(invoiceInsert[1][8]).toBe('150000');
    expect(invoiceInsert[1][9]).toBe(0);
    expect(JSON.stringify(res.body)).not.toContain('access-secret');
});
test('onboarding can enable automatic billing with the approved cycle and tax', async () => {
    mockOnboarding();
    const res = await request(app()).post('/admin/subscribers').set('Authorization', auth()).send({
        external_reference: 'customer-1', display_name: 'Alice', phone: '0712345678',
        plan_id: 1, access_type: 'PPPOE', nas_id: id, password: 'access-secret',
        billing_enabled: true, cycle_days: 30, tax_bps: 1600,
        restricted_profile: 'billing-renewal', restricted_rate: '128k/128k', network_reviewed: true,
    });
    expect(res.status).toBe(201);
    const policy = client.query.mock.calls.find(call => call[0].includes('INSERT INTO service_billing_policies'));
    expect(policy[1]).toEqual([serviceId, 30, 1600, 'billing-renewal', '128k/128k', 'RESTRICT']);
    const invoiceInsert = client.query.mock.calls.find(call => call[0].includes('INSERT INTO billing_invoices'));
    expect(invoiceInsert[1][8]).toBe('150000');
    expect(invoiceInsert[1][9]).toBe(1600);
});
test('automatic billing cannot be enabled without a configured router', async () => {
    const res = await request(app()).post('/admin/subscribers').set('Authorization', auth()).send({
        external_reference: 'customer-1', display_name: 'Alice', phone: '0712345678',
        plan_id: 1, access_type: 'PPPOE', billing_enabled: true, network_reviewed: true,
    });
    expect(res.status).toBe(400);
    expect(withTransaction).not.toHaveBeenCalled();
});
test('automatic billing requires the restricted profile review', async () => {
    const res = await request(app()).post('/admin/subscribers').set('Authorization', auth()).send({
        external_reference: 'customer-1', display_name: 'Alice', phone: '0712345678',
        plan_id: 1, access_type: 'PPPOE', nas_id: id, password: 'access-secret',
        billing_enabled: true, network_reviewed: false,
    });
    expect(res.status).toBe(400);
    expect(withTransaction).not.toHaveBeenCalled();
});
test('onboarding rejects an unknown depletion action before any database work', async () => {
    const res = await request(app()).post('/admin/subscribers').set('Authorization', auth()).send({
        external_reference: 'customer-1', display_name: 'Alice', phone: '0712345678',
        plan_id: 1, access_type: 'PPPOE', nas_id: id, password: 'access-secret',
        billing_enabled: true, network_reviewed: true, depletion_action: 'DELETE',
    });
    expect(res.status).toBe(400);
    expect(withTransaction).not.toHaveBeenCalled();
});
test('connect on create requires a configured router and password', async () => {
    const res = await request(app()).post('/admin/subscribers').set('Authorization', auth()).send({
        external_reference: 'customer-1', display_name: 'Alice', phone: '0712345678',
        plan_id: 1, access_type: 'PPPOE', connect_now: true,
    });
    expect(res.status).toBe(400);
    expect(withTransaction).not.toHaveBeenCalled();
});
test('connect on create without automatic billing queues activation', async () => {
    mockOnboarding();
    const res = await request(app()).post('/admin/subscribers').set('Authorization', auth()).send({
        external_reference: 'customer-1', display_name: 'Alice', phone: '0712345678',
        plan_id: 1, access_type: 'PPPOE', nas_id: id, password: 'access-secret', connect_now: true,
    });
    expect(res.status).toBe(201);
    const job = client.query.mock.calls.find(call => call[0].includes('INSERT INTO service_network_jobs'));
    expect(job[1]).toEqual([serviceId, 'ENABLE', 'PAID']);
    expect(res.body.job).toMatchObject({ operation: 'ENABLE', target_mode: 'PAID' });
    expect(res.body.service.status).toBe('PROVISIONING');
});
test('connect on create with automatic billing starts in the depleted state', async () => {
    mockOnboarding();
    const res = await request(app()).post('/admin/subscribers').set('Authorization', auth()).send({
        external_reference: 'customer-1', display_name: 'Alice', phone: '0712345678',
        plan_id: 1, access_type: 'PPPOE', nas_id: id, password: 'access-secret', connect_now: true,
        billing_enabled: true, depletion_action: 'DISCONNECT', network_reviewed: true,
    });
    expect(res.status).toBe(201);
    const policy = client.query.mock.calls.find(call => call[0].includes('INSERT INTO service_billing_policies'));
    expect(policy[1][5]).toBe('DISCONNECT');
    const job = client.query.mock.calls.find(call => call[0].includes('INSERT INTO service_network_jobs'));
    expect(job[1]).toEqual([serviceId, 'DISABLE', 'DISCONNECTED']);
    expect(res.body.service.status).toBe('SUSPEND_PENDING');
});
test('connect on create with automatic billing and the default policy restricts access', async () => {
    mockOnboarding();
    const res = await request(app()).post('/admin/subscribers').set('Authorization', auth()).send({
        external_reference: 'customer-1', display_name: 'Alice', phone: '0712345678',
        plan_id: 1, access_type: 'PPPOE', nas_id: id, password: 'access-secret', connect_now: true,
        billing_enabled: true, network_reviewed: true,
    });
    expect(res.status).toBe(201);
    expect(client.query.mock.calls.find(call => call[0].includes('INSERT INTO service_network_jobs'))[1])
        .toEqual([serviceId, 'RESTRICT', 'RESTRICTED']);
});
test('PPPoE onboarding with a router requires a password before any database work', async () => {
    const res = await request(app()).post('/admin/subscribers').set('Authorization', auth()).send({
        external_reference: 'customer-1', display_name: 'Alice', phone: '0712345678',
        plan_id: 1, access_type: 'PPPOE', nas_id: id,
    });
    expect(res.status).toBe(400);
    expect(withTransaction).not.toHaveBeenCalled();
});
test('Hotspot onboarding creates a service without a PPPoE configuration or invoice', async () => {
    mockOnboarding({ access: 'HOTSPOT', planName: 'Hotspot 1H', price: '100.00', account: 'P0000000002' });
    const res = await request(app()).post('/admin/subscribers').set('Authorization', auth()).send({
        external_reference: 'customer-2', display_name: 'Bob', phone: '0712345678',
        plan_id: 1, access_type: 'HOTSPOT', nas_id: id, password: 'ignored-secret',
    });
    expect(res.status).toBe(201);
    expect(res.body.network).toBeNull();
    expect(res.body.invoice).toBeNull();
    expect(client.query.mock.calls.some(call => call[0].includes('INSERT INTO billing_invoices'))).toBe(false);
});
test('onboarding an inactive plan rolls back the subscriber', async () => {
    client.query
        .mockResolvedValueOnce({ rows: [{ id }] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ rowCount: 0 });
    const res = await request(app()).post('/admin/subscribers').set('Authorization', auth()).send({
        external_reference: 'customer-3', display_name: 'Carol', phone: '0712345678',
        plan_id: 99, access_type: 'PPPOE',
    });
    expect(res.status).toBe(409);
});
test('subscriber detail returns plan, amount due and PPPoE username', async () => {
    query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id, display_name: 'Alice' }] })
        .mockResolvedValueOnce({ rows: [{
            id: '12345678-1234-4234-8234-123456789014', billing_account: 'P0000000001',
            plan_name: 'Home 10M', outstanding_minor: '250000', pppoe_username: 'P0000000001',
        }] });
    const res = await request(app()).get(`/admin/subscribers/${id}`).set('Authorization', auth());
    expect(res.status).toBe(200);
    expect(res.body.services[0]).toMatchObject({
        plan_name: 'Home 10M', outstanding_minor: '250000', pppoe_username: 'P0000000001',
    });
    expect(query.mock.calls[1][0]).not.toContain('encrypted_password');
});
test.each(['HOTSPOT', 'PPPOE'])('creates an audited draft %s service without network commands', async access_type => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id, archived_at: null }] }).mockResolvedValueOnce({ rowCount: 1 })
        .mockResolvedValueOnce({ rows: [{ id, status: 'DRAFT', access_type }] }).mockResolvedValueOnce({});
    const res = await request(app()).post(`/admin/subscribers/${id}/services`).set('Authorization', auth()).send({ service_reference: 'line-1', access_type, plan_id: 1, status: 'ACTIVE' });
    expect(res.status).toBe(201);
    expect(res.body.service.status).toBe('DRAFT');
    expect(client.query.mock.calls[2][0]).not.toContain('ACTIVE');
    expect(client.query.mock.calls[3][1][1]).toBe('CREATE_SERVICE');
});
test('inactive plan prevents service creation', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id, archived_at: null }] }).mockResolvedValueOnce({ rowCount: 0 });
    const res = await request(app()).post(`/admin/subscribers/${id}/services`).set('Authorization', auth()).send({ service_reference: 'line-1', access_type: 'HOTSPOT', plan_id: 1 });
    expect(res.status).toBe(409);
    expect(client.query).toHaveBeenCalledTimes(2);
});
test('missing subscriber returns 404', async () => {
    query.mockResolvedValueOnce({ rowCount: 0 });
    expect((await request(app()).get(`/admin/subscribers/${id}`).set('Authorization', auth())).status).toBe(404);
});
test('invalid pagination is rejected before SQL', async () => {
    expect((await request(app()).get('/admin/subscribers?offset=-1').set('Authorization', auth())).status).toBe(400);
    expect(query).not.toHaveBeenCalled();
});
function setupVoucher(overrides = {}, accessType = 'HOTSPOT') {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id, plan_id: 1, access_type: accessType }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: voucherId, plan_id: 1, payment_status: 'SUCCESS', service_id: null, ...overrides }] })
        .mockResolvedValueOnce({}).mockResolvedValueOnce({});
}
async function link() {
    return request(app()).post(`/admin/services/${id}/vouchers`).set('Authorization', auth()).send({ voucher_id: voucherId, reason: 'Verified subscriber ownership with the customer' });
}
test('voucher linking updates only the service association and audits atomically', async () => {
    setupVoucher();
    const res = await link();
    expect(res.status).toBe(200);
    expect(client.query.mock.calls[1][0]).toContain('FOR UPDATE OF hu');
    expect(client.query.mock.calls[2][1]).toEqual([id, voucherId]);
    expect(client.query.mock.calls[2][0]).not.toMatch(/password|expires_at|is_active/);
    expect(client.query.mock.calls[3][1][1]).toBe('LINK_SERVICE_VOUCHER');
});
test.each([{ service_id: 'another-service' }, { plan_id: 2 }, { plan_id: null }, { payment_status: 'REVERSED' }])('refuses unsafe voucher association %p', async overrides => {
    setupVoucher(overrides);
    expect((await link()).status).toBe(409);
    expect(client.query).toHaveBeenCalledTimes(2);
});
test('Hotspot voucher cannot be linked to PPPoE service', async () => {
    setupVoucher({}, 'PPPOE');
    expect((await link()).status).toBe(409);
    expect(client.query).toHaveBeenCalledTimes(1);
});
test('voucher listing never selects credentials', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    expect((await request(app()).get(`/admin/services/${id}/vouchers`).set('Authorization', auth())).status).toBe(200);
    expect(query.mock.calls[0][0]).not.toMatch(/password|SELECT \*/i);
});
test.each([['post', '/subscribers'], ['get', '/subscribers'], ['post', `/subscribers/${id}/services`], ['post', `/services/${id}/vouchers`]])('requires authentication for %s %s', async (method, path) => {
    expect((await request(app())[method]('/admin' + path)).status).toBe(401);
    expect(withTransaction).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
});
