'use strict';
jest.mock('../db', () => ({ query: jest.fn(), withTransaction: jest.fn() }));
jest.mock('../config/env', () => ({ ...jest.requireActual('../config/env'), radius: { bridgeToken: 'a'.repeat(48), allowedIps: ['127.0.0.1', '::1'] } }));
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const config = require('../config/env');
const { encryptSecret } = require('../utils/crypto');
const { query, withTransaction } = require('../db');
const { normalizeAccounting, recordAccounting } = require('../services/radiusAccounting');
const radiusRoutes = require('../routes/radiusRoutes');
const adminRoutes = require('../routes/adminRoutes');
const id = '12345678-1234-4234-8234-123456789012';
const event = { username: 'subscriber', nas_ip: '192.0.2.10', policy_version: '2', session_id: 'session-1', unique_session_id: 'unique-1', status: 'Interim-Update', session_seconds: '300', input_octets: '500', output_octets: '1000' };
const bridgeAuth = () => 'Basic ' + Buffer.from('billing:' + config.radius.bridgeToken).toString('base64');
const adminAuth = () => 'Bearer ' + jwt.sign({ sub: 'operator', role: 'admin' }, config.auth.jwtSecret);
let client;
function app() { const app = express(); app.use(express.json()); app.use('/internal/radius', radiusRoutes); app.use('/admin', adminRoutes); return app; }
beforeEach(() => {
    jest.resetAllMocks(); config.radius.bridgeToken = 'a'.repeat(48); config.radius.allowedIps = ['127.0.0.1', '::1'];
    client = { query: jest.fn() }; withTransaction.mockImplementation(fn => fn(client));
});
test('HTTP bridge disabled without a strong configured token', async () => {
    config.radius.bridgeToken = '';
    expect((await request(app()).post('/internal/radius/authorize').send({})).status).toBe(503);
    expect(query).not.toHaveBeenCalled();
});
test('admin tokens cannot retrieve RADIUS known-good passwords', async () => {
    expect((await request(app()).post('/internal/radius/authorize').set('Authorization', adminAuth()).send({ username: 'subscriber', nas_ip: '192.0.2.10', policy_version: '2' })).status).toBe(403);
    expect(query).not.toHaveBeenCalled();
});
test('forwarding headers cannot bypass socket peer allowlist', async () => {
    config.radius.allowedIps = ['192.0.2.10'];
    expect((await request(app()).post('/internal/radius/authorize').set('Authorization', bridgeAuth()).set('X-Forwarded-For', '192.0.2.10').send({})).status).toBe(403);
    expect(query).not.toHaveBeenCalled();
});
test('known-good password is available only to bound active RADIUS services with no xlat expansion', async () => {
    query.mockResolvedValueOnce({ rowCount: 1, rows: [{ encrypted_password: encryptSecret('secret%{exec:bad}'), expected_rate: '2M/2M', profile_name: 'plan-1' }] });
    const res = await request(app()).post('/internal/radius/authorize').set('Authorization', bridgeAuth()).type('form').send({ username: 'subscriber', nas_ip: '192.0.2.10', policy_version: '2' });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body['control:Cleartext-Password']).toMatchObject({ value: ['secret%{exec:bad}'], do_xlat: false });
    expect(res.body['reply:Acct-Interim-Interval'].value).toEqual([300]);
    expect(JSON.stringify(res.body)).not.toContain('Auth-Type');
    expect(query.mock.calls[0][0]).toContain("s.status = 'ACTIVE'");
    expect(query.mock.calls[0][0]).toContain("c.auth_mode = 'RADIUS'");
    expect(query.mock.calls[0][1]).toEqual(['subscriber', '192.0.2.10']);
});
test('unknown or suspended service receives no credentials', async () => {
    query.mockResolvedValue({ rowCount: 0, rows: [] });
    const res = await request(app()).post('/internal/radius/authorize').set('Authorization', bridgeAuth()).send({ username: 'subscriber', nas_ip: '192.0.2.10', policy_version: '2' });
    expect(res.status).toBe(403); expect(res.text).toBe('');
});
test('authorization database outage fails closed', async () => {
    query.mockRejectedValue(new Error('offline'));
    expect((await request(app()).post('/internal/radius/authorize').set('Authorization', bridgeAuth()).send({ username: 'subscriber', nas_ip: '192.0.2.10', policy_version: '2' })).status).toBe(503);
});
test('64-bit counter rollover is exact', () => {
    expect(normalizeAccounting({ ...event, input_octets: '4294967295', input_gigawords: '4294967295' }).input_bytes).toBe('18446744073709551615');
});
test.each([{ input_octets: '-1' }, { input_octets: '4294967296' }, { session_seconds: 'NaN' }, { nas_ip: 'evil' }, { status: 'Accounting-On' }, { framed_ip: 'bad' }, { session_id: '' }])('rejects malformed accounting %p', changes => {
    expect(() => normalizeAccounting({ ...event, ...changes })).toThrow();
});
function accountingSetup(inserted = true) {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ service_id: id, nas_id: id }] })
        .mockResolvedValueOnce({ rows: [{ radius_reset_at: null }] }).mockResolvedValueOnce({}).mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({ rowCount: inserted ? 1 : 0, rows: [] }).mockResolvedValueOnce({});
}
test('accounting event and monotonic session update commit through same transaction', async () => {
    accountingSetup();
    expect(await recordAccounting({ ...event, status: 'Stop' })).toEqual({ duplicate: false });
    expect(client.query.mock.calls[4][0]).toContain('radius_accounting_events');
    const [sql, args] = client.query.mock.calls[5];
    expect(sql).toContain('GREATEST(radius_sessions.input_bytes, EXCLUDED.input_bytes)');
    expect(sql).toContain('COALESCE(radius_sessions.stopped_at, EXCLUDED.stopped_at)');
    expect(args[7]).toBeInstanceOf(Date);
    expect(args[9]).toBe('500');
});
test('duplicate accounting never updates or adds cumulative counters', async () => {
    accountingSetup(false);
    expect(await recordAccounting(event)).toEqual({ duplicate: true });
    expect(client.query).toHaveBeenCalledTimes(5);
});
test('raw subscriber password is discarded from retained accounting evidence', async () => {
    accountingSetup(); await recordAccounting({ ...event, password: 'must-not-store' });
    expect(client.query.mock.calls[4][1][3]).not.toContain('must-not-store');
});
test('session identity conflicts cannot corrupt another service', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ service_id: id, nas_id: id }] }).mockResolvedValueOnce({ rows: [{ radius_reset_at: null }] }).mockResolvedValueOnce({})
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ service_id: 'other' }] });
    await expect(recordAccounting(event)).rejects.toThrow('identity conflict');
    expect(client.query).toHaveBeenCalledTimes(4);
});
test('accounting acknowledges only successful durable persistence', async () => {
    accountingSetup();
    expect((await request(app()).post('/internal/radius/accounting').set('Authorization', bridgeAuth()).type('form').send(event)).status).toBe(204);
});
test('accounting database failure returns retryable HTTP error', async () => {
    client.query.mockRejectedValue(new Error('offline'));
    expect((await request(app()).post('/internal/radius/accounting').set('Authorization', bridgeAuth()).send(event)).status).toBe(503);
});
test('NAS binding is an audited admin action', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id, radius_source_ip: null }] }).mockResolvedValueOnce({}).mockResolvedValueOnce({});
    const res = await request(app()).post(`/admin/routers/${id}/radius`).set('Authorization', adminAuth()).send({ source_ip: '192.0.2.10', reason: 'Approved lab RADIUS NAS integration' });
    expect(res.status).toBe(201);
    expect(client.query.mock.calls[2][0]).toContain('admin_audit_log');
});
test('session reports require admin authentication and use decimal strings', async () => {
    expect((await request(app()).get(`/admin/services/${id}/sessions`)).status).toBe(401);
    query.mockResolvedValueOnce({ rows: [] });
    expect((await request(app()).get(`/admin/services/${id}/sessions`).set('Authorization', adminAuth())).status).toBe(200);
    expect(query.mock.calls[0][0]).toContain('input_bytes::text');
    expect(query.mock.calls[0][0]).not.toContain('password');
});

test('RADIUS service config requires the NAS central-auth binding', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id, access_type: 'PPPOE', status: 'DRAFT', plan_active: true, speed_limit_up_down: '2M/2M' }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id, radius_enabled: false }] });
    const res = await request(app()).post(`/admin/services/${id}/network`).set('Authorization', adminAuth()).send({ nas_id: id, username: 'subscriber', password: 'secret', profile_name: 'plan-1', reason: 'Approved RADIUS lab configuration', auth_mode: 'RADIUS' });
    expect(res.status).toBe(409);
    expect(client.query).toHaveBeenCalledTimes(2);
});
test('RADIUS mode and plan policy are saved with encrypted credentials and audit', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id, access_type: 'PPPOE', status: 'DRAFT', plan_active: true, speed_limit_up_down: '2M/2M' }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id, radius_enabled: true }] }).mockResolvedValueOnce({}).mockResolvedValueOnce({});
    const res = await request(app()).post(`/admin/services/${id}/network`).set('Authorization', adminAuth()).send({ nas_id: id, username: 'subscriber', password: 'secret', profile_name: 'plan-1', reason: 'Approved RADIUS lab configuration', auth_mode: 'RADIUS' });
    expect(res.status).toBe(201);
    expect(client.query.mock.calls[2][1][6]).toBe('RADIUS');
    expect(client.query.mock.calls[2][1][3]).not.toBe('secret');
    expect(client.query.mock.calls[3][0]).toContain('admin_audit_log');
});
test('identical accounting packets deduplicate despite receive-time differences', async () => {
    accountingSetup(); await recordAccounting({ ...event, delay_seconds: '1' });
    const hash = client.query.mock.calls[4][1][2];
    client.query.mockReset(); accountingSetup(false);
    await recordAccounting({ ...event, delay_seconds: '9' });
    expect(client.query.mock.calls[4][1][2]).toBe(hash);
});

test('old FreeRADIUS templates cannot silently bypass post-auth admission', async () => {
    const res = await request(app()).post('/internal/radius/authorize').set('Authorization', bridgeAuth()).send({ username: 'subscriber', nas_ip: '192.0.2.10' });
    expect(res.status).toBe(400);
    expect(query).not.toHaveBeenCalled();
});
