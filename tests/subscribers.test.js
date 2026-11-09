'use strict';
jest.mock('../db', () => ({ query: jest.fn(), withTransaction: jest.fn() }));
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const config = require('../config/env');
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
test('subscriber creation normalizes phone and audits without treating phone as identity', async () => {
    client.query.mockResolvedValueOnce({ rows: [{ id }] }).mockResolvedValueOnce({});
    const res = await request(app()).post('/admin/subscribers').set('Authorization', auth()).send({ external_reference: ' customer-1 ', display_name: ' Example ', phone: '0712345678' });
    expect(res.status).toBe(201);
    expect(client.query.mock.calls[0][1]).toEqual(['customer-1', 'Example', '254712345678', null]);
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
test.each(['HOTSPOT', 'PPPOE'])('creates an audited draft %s service without network commands', async access_type => {
    client.query.mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce({ rowCount: 1 })
        .mockResolvedValueOnce({ rows: [{ id, status: 'DRAFT', access_type }] }).mockResolvedValueOnce({});
    const res = await request(app()).post(`/admin/subscribers/${id}/services`).set('Authorization', auth()).send({ service_reference: 'line-1', access_type, plan_id: 1, status: 'ACTIVE' });
    expect(res.status).toBe(201);
    expect(res.body.service.status).toBe('DRAFT');
    expect(client.query.mock.calls[2][0]).not.toContain('ACTIVE');
    expect(client.query.mock.calls[3][1][1]).toBe('CREATE_SERVICE');
});
test('inactive plan prevents service creation', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce({ rowCount: 0 });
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
