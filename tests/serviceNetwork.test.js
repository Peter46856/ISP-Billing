'use strict';
jest.mock('../db', () => ({ query: jest.fn(), withTransaction: jest.fn() }));
jest.mock('../services/pppoeProvisioning', () => ({ applyPppoePolicy: jest.fn() }));
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const config = require('../config/env');
const { decryptSecret } = require('../utils/crypto');
const { query, withTransaction } = require('../db');
const { applyPppoePolicy } = require('../services/pppoeProvisioning');
const { runServiceNetworkPass } = require('../workers/serviceNetworkWorker');
const routes = require('../routes/adminRoutes');
const id = '12345678-1234-4234-8234-123456789012';
const auth = () => 'Bearer ' + jwt.sign({ sub: 'operator', role: 'admin' }, config.auth.jwtSecret);
let client;
function app() { const app = express(); app.use(express.json()); app.use('/admin', routes); return app; }
beforeEach(() => { jest.resetAllMocks(); client = { query: jest.fn() }; withTransaction.mockImplementation(fn => fn(client)); });
test('router inventory stores encrypted secrets and audits without returning them', async () => {
    client.query.mockResolvedValueOnce({ rows: [{ id, name: 'nas' }] }).mockResolvedValueOnce({});
    const res = await request(app()).post('/admin/routers').set('Authorization', auth()).send({ name: 'nas', host: '192.168.1.1', api_username: 'api', password: 'router-secret' });
    expect(res.status).toBe(201);
    expect(decryptSecret(client.query.mock.calls[0][1][4])).toBe('router-secret');
    expect(JSON.stringify(res.body)).not.toContain('secret');
    expect(client.query.mock.calls[1][0]).toContain('admin_audit_log');
});
test.each(['http://router', 'router/path', 'router@evil', 'router:80'])('rejects host URL injection %s', async host => {
    expect((await request(app()).post('/admin/routers').set('Authorization', auth()).send({ name: 'nas', host, api_username: 'api', password: 'secret' })).status).toBe(400);
    expect(withTransaction).not.toHaveBeenCalled();
});
test('draft PPPoE config captures plan policy and encrypts access password', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id, access_type: 'PPPOE', status: 'DRAFT', plan_active: true, speed_limit_up_down: '2M/2M' }] })
        .mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce({}).mockResolvedValueOnce({});
    const res = await request(app()).post(`/admin/services/${id}/network`).set('Authorization', auth()).send({ nas_id: id, username: 'subscriber', password: 'access-secret', profile_name: 'plan-1', reason: 'Configured from verified customer order' });
    expect(res.status).toBe(201);
    expect(decryptSecret(client.query.mock.calls[2][1][3])).toBe('access-secret');
    expect(client.query.mock.calls[2][1][5]).toBe('2M/2M');
    expect(applyPppoePolicy).not.toHaveBeenCalled();
});
async function state(action) { return request(app()).post(`/admin/services/${id}/network-state`).set('Authorization', auth()).send({ action, reason: 'Authorized subscriber service change' }); }
test('activation queues work, updates intended state and audits in one transaction', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id, access_type: 'PPPOE', status: 'DRAFT' }] })
        .mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce({ rows: [{ id: 'job', operation: 'ENABLE', status: 'PENDING' }] })
        .mockResolvedValueOnce({}).mockResolvedValueOnce({});
    expect((await state('ACTIVATE')).status).toBe(202);
    expect(client.query.mock.calls[3][1]).toEqual([id, 'ENABLE']);
    expect(client.query.mock.calls[4][1]).toEqual(['PROVISIONING', id]);
    expect(client.query.mock.calls[5][0]).toContain('admin_audit_log');
    expect(applyPppoePolicy).not.toHaveBeenCalled();
});
test('in-flight activation cannot be double queued', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id, access_type: 'PPPOE', status: 'PROVISIONING' }] });
    expect((await state('ACTIVATE')).status).toBe(409);
    expect(client.query).toHaveBeenCalledTimes(1);
});
test('audit failure propagates and prevents successful activation response', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id, access_type: 'PPPOE', status: 'ACTIVE' }] })
        .mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce({ rows: [{ id: 'job' }] })
        .mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('audit failed'));
    expect((await state('SUSPEND')).status).toBe(500);
});
function job(attempts = 0, operation = 'ENABLE') {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'job', service_id: id, attempts, operation }] })
        .mockResolvedValueOnce({}).mockResolvedValueOnce({}).mockResolvedValueOnce({});
}
test.each([['ENABLE', 'ACTIVE'], ['DISABLE', 'SUSPENDED']])('worker confirms %s only after router success', async (operation, status) => {
    job(0, operation); applyPppoePolicy.mockResolvedValue();
    await runServiceNetworkPass();
    expect(client.query.mock.calls[0][0]).toContain('FOR UPDATE OF j, s SKIP LOCKED');
    expect(client.query.mock.calls[1][1][0]).toBe('SUCCESS');
    expect(client.query.mock.calls[3][1]).toEqual([status, id]);
    expect(client.query.mock.calls[4][0]).toContain('admin_audit_log');
});
test('worker records the stored target mode for shared DISABLE jobs', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'job', service_id: id, attempts: 0, operation: 'DISABLE', target_mode: 'DISCONNECTED' }] })
        .mockResolvedValueOnce({}).mockResolvedValueOnce({}).mockResolvedValueOnce({}).mockResolvedValueOnce({});
    applyPppoePolicy.mockResolvedValue();
    await runServiceNetworkPass();
    expect(client.query.mock.calls[2][1]).toEqual(['DISCONNECTED', id]);
});
test('router failure retains pending state for retry', async () => {
    job(); applyPppoePolicy.mockRejectedValue(new Error('router offline'));
    await runServiceNetworkPass();
    expect(client.query.mock.calls[1][1]).toEqual(['PENDING', 1, 'router offline', 'job']);
    expect(client.query).toHaveBeenCalledTimes(2);
});
test('exhausted router retries produce an audited ERROR state', async () => {
    job(7); applyPppoePolicy.mockRejectedValue(new Error('router offline'));
    await runServiceNetworkPass();
    expect(client.query.mock.calls[1][1][0]).toBe('FAILED');
    expect(client.query.mock.calls[2][1]).toEqual(['ERROR', id]);
});
test('worker database failure propagates for rollback and replay', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'job', service_id: id, attempts: 0, operation: 'ENABLE' }] }).mockRejectedValueOnce(new Error('database offline'));
    applyPppoePolicy.mockResolvedValue();
    await expect(runServiceNetworkPass()).rejects.toThrow('database offline');
});
test('inventory listing excludes credentials', async () => {
    query.mockResolvedValue({ rows: [] });
    expect((await request(app()).get('/admin/routers').set('Authorization', auth())).status).toBe(200);
    expect(query.mock.calls[0][0]).not.toContain('password');
});
test.each([['post', '/routers'], ['get', '/routers'], ['post', `/services/${id}/network`], ['post', `/services/${id}/network-state`]])('requires admin authentication for %s %s', async (method, path) => {
    expect((await request(app())[method]('/admin' + path)).status).toBe(401);
    expect(withTransaction).not.toHaveBeenCalled();
});
