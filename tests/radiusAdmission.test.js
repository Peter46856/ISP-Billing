'use strict';
jest.mock('../db', () => ({ query: jest.fn(), withTransaction: jest.fn() }));
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const config = require('../config/env');
const { query, withTransaction } = require('../db');
const { admitLogin, parseToken } = require('../services/radiusAdmission');
const routes = require('../routes/adminRoutes');
const id = '12345678-1234-4234-8234-123456789012';
const token = '12345678-1234-4234-8234-123456789013';
const admission = { username: 'subscriber', nas_ip: '192.0.2.10', admission_token: 'billing:' + token };
let client;
beforeEach(() => { jest.resetAllMocks(); client = { query: jest.fn() }; withTransaction.mockImplementation(fn => fn(client)); });
function setup(count = 0, limit = 1) {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ service_id: id, nas_id: id, max_sessions: limit }] }).mockResolvedValueOnce({ rows: [{ radius_accounting_state: 'ON' }] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] }).mockResolvedValueOnce({ rows: [{ count: String(count) }] }).mockResolvedValueOnce({});
}
function app() { const app = express(); app.use(express.json()); app.use('/admin', routes); return app; }
const auth = () => 'Bearer ' + jwt.sign({ sub: 'operator', role: 'admin' }, config.auth.jwtSecret);
test('accepts both decoded and hex-encoded Class values', () => {
    expect(parseToken('billing:' + token)).toBe(token);
    expect(parseToken('0x' + Buffer.from('billing:' + token).toString('hex'))).toBe(token);
});
test.each(['bad', 'billing:wrong', [], null])('rejects malformed tokens %p', value => expect(() => parseToken(value)).toThrow());
test('admission serializes on service state and counts active sessions plus live unclaimed reservations', async () => {
    setup();
    expect(await admitLogin(admission)).toEqual({ duplicate: false });
    expect(client.query.mock.calls[0][0]).toContain('FOR UPDATE OF s');
    expect(client.query.mock.calls[3][0]).toContain('stopped_at IS NULL');
    expect(client.query.mock.calls[3][0]).toContain('expires_at > NOW()');
    expect(client.query.mock.calls[4][1]).toEqual([token, id, id]);
});
test('full capacity rejects without creating a reservation', async () => {
    setup(1); await expect(admitLogin(admission)).rejects.toMatchObject({ status: 403 });
    expect(client.query).toHaveBeenCalledTimes(4);
});
test('same live token can be retried without occupying another slot', async () => {
    setup(); client.query.mockReset().mockResolvedValueOnce({ rowCount: 1, rows: [{ service_id: id, nas_id: id, max_sessions: 1 }] }).mockResolvedValueOnce({ rows: [{ radius_accounting_state: 'ON' }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ service_id: id, nas_id: id, claimed_session_id: null, live: true }] });
    expect(await admitLogin(admission)).toEqual({ duplicate: true });
    expect(client.query).toHaveBeenCalledTimes(3);
});
test('expired token cannot be revived by a delayed post-auth retry', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ service_id: id, nas_id: id, max_sessions: 1 }] }).mockResolvedValueOnce({ rows: [{ radius_accounting_state: 'ON' }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ service_id: id, nas_id: id, claimed_session_id: null, live: false }] });
    await expect(admitLogin(admission)).rejects.toMatchObject({ status: 403 });
});
test('inactive or unknown service fails closed at admission time', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 0 });
    await expect(admitLogin(admission)).rejects.toMatchObject({ status: 403 });
});
test('policy update is audited in the same transaction', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ service_id: id, max_sessions: 1 }] }).mockResolvedValueOnce({}).mockResolvedValueOnce({});
    const res = await request(app()).put(`/admin/services/${id}/radius-policy`).set('Authorization', auth()).send({ max_sessions: 2, reason: 'Approved second device for this subscriber' });
    expect(res.status).toBe(200);
    expect(client.query.mock.calls[2][0]).toContain('admin_audit_log');
});
test.each([0, 17, 1.5, '2'])('invalid session limit %p fails before SQL', async max_sessions => {
    expect((await request(app()).put(`/admin/services/${id}/radius-policy`).set('Authorization', auth()).send({ max_sessions, reason: 'Approved policy change' })).status).toBe(400);
    expect(withTransaction).not.toHaveBeenCalled();
});
function staleSetup(stale = true) {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ service_id: id }] }).mockResolvedValueOnce({})
        .mockResolvedValueOnce({ rows: [{ id, stopped_at: null, stale, last_event_at: new Date() }] })
        .mockResolvedValueOnce({}).mockResolvedValueOnce({});
}
test('confirmed stale close changes only accounting state and records audit', async () => {
    staleSetup();
    const res = await request(app()).post(`/admin/radius-sessions/${id}/close-stale`).set('Authorization', auth()).send({ confirmed_disconnected: true, reason: 'Confirmed the NAS no longer has this session' });
    expect(res.status).toBe(200);
    expect(res.body.network_disconnect_sent).toBe(false);
    expect(client.query.mock.calls[3][0]).toContain('ADMIN_CONFIRMED');
    expect(client.query.mock.calls[4][0]).toContain('admin_audit_log');
});
test('recent sessions cannot be closed through stale recovery', async () => {
    staleSetup(false);
    const res = await request(app()).post(`/admin/radius-sessions/${id}/close-stale`).set('Authorization', auth()).send({ confirmed_disconnected: true, reason: 'Confirmed the NAS no longer has this session' });
    expect(res.status).toBe(409); expect(client.query).toHaveBeenCalledTimes(3);
});
test('audit failure prevents a successful stale recovery response', async () => {
    staleSetup(); client.query.mockReset().mockResolvedValueOnce({ rowCount: 1, rows: [{ service_id: id }] }).mockResolvedValueOnce({})
        .mockResolvedValueOnce({ rows: [{ id, stopped_at: null, stale: true }] }).mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('audit unavailable'));
    const res = await request(app()).post(`/admin/radius-sessions/${id}/close-stale`).set('Authorization', auth()).send({ confirmed_disconnected: true, reason: 'Confirmed the NAS no longer has this session' });
    expect(res.status).toBe(500);
});
test('recovery requires explicit disconnection confirmation', async () => {
    const res = await request(app()).post(`/admin/radius-sessions/${id}/close-stale`).set('Authorization', auth()).send({ reason: 'The accounting stream appears silent' });
    expect(res.status).toBe(400); expect(withTransaction).not.toHaveBeenCalled();
});
test('policy and recovery endpoints require admin authentication', async () => {
    expect((await request(app()).put(`/admin/services/${id}/radius-policy`)).status).toBe(401);
    expect((await request(app()).post(`/admin/radius-sessions/${id}/close-stale`)).status).toBe(401);
    expect(query).not.toHaveBeenCalled(); expect(withTransaction).not.toHaveBeenCalled();
});
