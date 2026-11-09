'use strict';
jest.mock('../db', () => ({ query: jest.fn(), withTransaction: jest.fn() }));
jest.mock('../services/mpesaService', () => ({ queryStkStatus: jest.fn() }));
const { queryStkStatus } = require('../services/mpesaService');
const request = require('supertest');
const express = require('express');
const jwt = require('jsonwebtoken');
const config = require('../config/env');
const { withTransaction } = require('../db');
const { importSettlement, validateImport, classify, minorUnits } = require('../services/settlementReconciliation');
const routes = require('../routes/adminRoutes');
const id = '12345678-1234-4234-8234-123456789012';
const entry = { receipt_reference: 'receipt', checkout_reference: 'checkout', amount: '20.00', currency: 'KES' };
const tx = { id, amount: '20.00', status: 'SUCCESS', receipt_reference: 'receipt', reference_id: 'checkout' };
const input = { provider: 'MPESA_DARAJA', source_reference: 'statement-1', entries: [entry] };
let client;
beforeEach(() => {
    jest.resetAllMocks();
    client = { query: jest.fn() };
    withTransaction.mockImplementation(fn => fn(client));
});
function app() { const app = express(); app.use(express.json()); app.use('/admin', routes); return app; }
function token() { return 'Bearer ' + jwt.sign({ sub: 'operator', role: 'admin' }, config.auth.jwtSecret); }
test.each(['NaN', '0', '-2', '20.001', '1e2', '100000000', 20])('rejects invalid monetary amount %p', amount => {
    expect(() => minorUnits(amount)).toThrow();
});
test('compares decimal amounts without floating-point rounding', () => {
    expect(minorUnits('0.10') + minorUnits('0.20')).toBe(minorUnits('0.30'));
    expect(classify(entry, [tx])).toBe('MATCHED');
});
test.each([
    [[], 'UNMATCHED'], [[tx, tx], 'AMBIGUOUS'], [[{ ...tx, amount: '19.99' }], 'AMOUNT_MISMATCH'],
    [[{ ...tx, status: 'TIMEOUT' }], 'STATUS_MISMATCH'], [[{ ...tx, receipt_reference: 'other' }], 'RECEIPT_MISMATCH'],
    [[{ ...tx, reference_id: 'other' }], 'REFERENCE_MISMATCH'],
])('classifies discrepancies without settling payments', (rows, outcome) => expect(classify(entry, rows)).toBe(outcome));
test('rejects duplicate receipts and unsupported currency', () => {
    expect(() => validateImport({ ...input, entries: [entry, entry] })).toThrow('Duplicate');
    expect(() => validateImport({ ...input, entries: [{ ...entry, currency: 'USD' }] })).toThrow();
});
test('stores reconciliation results and audit together without changing transaction state', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id }] })
        .mockResolvedValueOnce({ rows: [tx] }).mockResolvedValueOnce({}).mockResolvedValueOnce({});
    expect(await importSettlement(input, 'operator', '127.0.0.1')).toEqual({ id, duplicate: false, summary: { MATCHED: 1 } });
    expect(client.query.mock.calls[1][1]).toEqual(['MPESA_DARAJA', 'receipt', 'checkout']);
    expect(client.query.mock.calls[2][1][6]).toBe('MATCHED');
    expect(client.query.mock.calls[3][0]).toContain('admin_audit_log');
    expect(client.query.mock.calls.some(([sql]) => /UPDATE transactions|INSERT INTO hotspot_users/.test(sql))).toBe(false);
});
test('identical imports are idempotent, including normalized amount formatting', async () => {
    let hash;
    client.query.mockImplementation(async (sql, args) => {
        if (sql.includes('INSERT INTO settlement_imports')) { hash = args[2]; return { rowCount: 0 }; }
        return { rows: [{ id, payload_hash: hash }] };
    });
    expect(await importSettlement(input, 'operator')).toEqual({ id, duplicate: true });
    expect(client.query).toHaveBeenCalledTimes(2);
});
test('conflicting statement content rejects reuse of the source reference', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 0 }).mockResolvedValueOnce({ rows: [{ id, payload_hash: 'different' }] });
    await expect(importSettlement(input, 'operator')).rejects.toMatchObject({ status: 409 });
});
test('audit failure propagates so the import transaction cannot commit', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id }] }).mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('audit unavailable'));
    await expect(importSettlement(input, 'operator')).rejects.toThrow('audit unavailable');
});
test.each(['RETRY', 'DISMISS'])('review event %s records prior state and reason atomically', async action => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id, status: 'REVIEW', attempts: 8, last_error: 'provider failure' }] })
        .mockResolvedValueOnce({ rows: [{ id, status: action === 'RETRY' ? 'PENDING' : 'DISMISSED' }] }).mockResolvedValueOnce({});
    const res = await request(app()).post(`/admin/payment-events/${id}/resolve`).set('Authorization', token()).send({ action, reason: 'Investigated provider delivery issue' });
    expect(res.status).toBe(200);
    expect(client.query.mock.calls[2][0]).toContain('admin_audit_log');
    expect(JSON.parse(client.query.mock.calls[2][1][3]).before.attempts).toBe(8);
});
test('resolved or queued events cannot be changed by a stale reviewer', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id, status: 'PENDING' }] });
    const res = await request(app()).post(`/admin/payment-events/${id}/resolve`).set('Authorization', token()).send({ action: 'DISMISS', reason: 'Investigated provider delivery issue' });
    expect(res.status).toBe(409);
    expect(client.query).toHaveBeenCalledTimes(1);
});
test('resolution audit failure fails the request and transaction', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id, status: 'REVIEW' }] })
        .mockResolvedValueOnce({ rows: [{ id, status: 'PENDING' }] }).mockRejectedValueOnce(new Error('audit unavailable'));
    const res = await request(app()).post(`/admin/payment-events/${id}/resolve`).set('Authorization', token()).send({ action: 'RETRY', reason: 'Investigated provider delivery issue' });
    expect(res.status).toBe(500);
});
test('authentication is required for imports and resolutions', async () => {
    expect((await request(app()).post('/admin/settlement-imports').send(input)).status).toBe(401);
    expect((await request(app()).post(`/admin/payment-events/${id}/resolve`).send({})).status).toBe(401);
    expect(withTransaction).not.toHaveBeenCalled();
});
test('invalid resolution input is rejected before database access', async () => {
    const res = await request(app()).post(`/admin/payment-events/${id}/resolve`).set('Authorization', token()).send({ action: 'FORCE_SUCCESS', reason: 'x' });
    expect(res.status).toBe(400);
    expect(withTransaction).not.toHaveBeenCalled();
});


function setupCheck(recent = false) {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id, provider: 'MPESA_DARAJA', reference_id: 'checkout' }] })
        .mockResolvedValueOnce({ rowCount: recent ? 1 : 0, rows: [] })
        .mockResolvedValueOnce({ rows: [{ id: 'check' }] }).mockResolvedValueOnce({})
        .mockResolvedValueOnce({}).mockResolvedValueOnce({});
}
test('Daraja status checks are authenticated', async () => {
    expect((await request(app()).post(`/admin/transactions/${id}/mpesa-query`)).status).toBe(401);
    expect(queryStkStatus).not.toHaveBeenCalled();
});
test('Daraja query stores evidence and audit without settling the payment', async () => {
    setupCheck();
    queryStkStatus.mockResolvedValue({ result_code: '0', checkout_reference: 'checkout' });
    const res = await request(app()).post(`/admin/transactions/${id}/mpesa-query`).set('Authorization', token());
    expect(res.status).toBe(200);
    expect(res.body.settlement_changed).toBe(false);
    expect(queryStkStatus).toHaveBeenCalledWith('checkout');
    expect(withTransaction).toHaveBeenCalledTimes(2);
    expect(client.query.mock.calls[4][1][0]).toBe('OBSERVED');
    expect(client.query.mock.calls.some(([sql]) => /UPDATE transactions/.test(sql))).toBe(false);
});
test('per-payment cooldown prevents repeated upstream queries', async () => {
    setupCheck(true);
    const res = await request(app()).post(`/admin/transactions/${id}/mpesa-query`).set('Authorization', token());
    expect(res.status).toBe(429);
    expect(queryStkStatus).not.toHaveBeenCalled();
});
test('provider outage persists a sanitized error observation', async () => {
    setupCheck();
    queryStkStatus.mockRejectedValue(new Error('sensitive upstream details'));
    const res = await request(app()).post(`/admin/transactions/${id}/mpesa-query`).set('Authorization', token());
    expect(res.status).toBe(502);
    expect(res.body.check.status).toBe('ERROR');
    expect(JSON.stringify(res.body)).not.toContain('sensitive');
    expect(client.query.mock.calls[4][1][0]).toBe('ERROR');
});
