'use strict';
jest.mock('../db', () => ({ query: jest.fn(), withTransaction: jest.fn() }));
const { withTransaction } = require('../db');
const { issueInvoice, normalize } = require('../services/invoicing');
const body = { service_id: '12345678-1234-4234-8234-123456789012', request_key: 'cycle-1', description: 'Monthly access', period_start: '2026-11-01', period_end: '2026-12-01', due_date: '2026-11-05', subtotal_minor: '10003', tax_bps: 1600 };
let client;
beforeEach(() => { jest.resetAllMocks(); client = { query: jest.fn() }; withTransaction.mockImplementation(fn => fn(client)); });
test.each([{ service_id: [body.service_id] }, { subtotal_minor: 100 }, { subtotal_minor: '1.20' }, { subtotal_minor: '-1' }, { subtotal_minor: '1000000000000' }, { tax_bps: undefined }, { tax_bps: 1.5 }, { period_end: '2026-02-30' }, { period_end: '2026-10-01' }, { due_date: '2026-11-31' }])('rejects ambiguous or invalid invoice input %p', patch => {
    expect(() => normalize({ ...body, ...patch })).toThrow();
});
test('line items are additive and must equal the invoice subtotal', () => {
    const itemised = { ...body, items: [
        { description: 'Monthly access', quantity: 1, unit_price_minor: '10000' },
        { description: 'Connection fee', quantity: 1, unit_price_minor: '3' },
    ] };
    expect(normalize(itemised).items.map(item => item.total_minor)).toEqual(['10000', '3']);
    expect(() => normalize({ ...itemised, subtotal_minor: '10004' })).toThrow(/equal subtotal/);
    expect(() => normalize({ ...body, items: [] })).toThrow(/1-100/);
});
test('uses exact minor units and half-up rounding, with audit in the same transaction', async () => {
    client.query.mockResolvedValueOnce({}).mockResolvedValueOnce({ rowCount: 0 }).mockResolvedValueOnce({ rowCount: 1, rows: [{ subscriber_id: 'subscriber' }] }).mockResolvedValueOnce({ rowCount: 0 }).mockResolvedValueOnce({ rows: [{ id: 'invoice', total_minor: '11603' }] }).mockResolvedValueOnce({});
    expect((await issueInvoice(body, 'admin', '127.0.0.1')).replayed).toBe(false);
    expect(client.query.mock.calls[4][1].slice(-2)).toEqual(['1600', '11603']);
    expect(client.query.mock.calls[5][0]).toContain('ISSUE_INVOICE');
});
test('retries return the same record and conflicting retries fail', async () => {
    const crypto = require('crypto');
    const hash = crypto.createHash('sha256').update(JSON.stringify(normalize(body))).digest('hex');
    client.query.mockResolvedValueOnce({}).mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'same', request_hash: hash }] });
    expect(await issueInvoice(body, 'admin', '127.0.0.1')).toMatchObject({ replayed: true, invoice: { id: 'same' } });
    client.query.mockResolvedValueOnce({}).mockResolvedValueOnce({ rowCount: 1, rows: [{ request_hash: 'different' }] });
    await expect(issueInvoice(body, 'admin', '127.0.0.1')).rejects.toMatchObject({ status: 409 });
});
test('overlapping periods cannot issue another invoice', async () => {
    client.query.mockResolvedValueOnce({}).mockResolvedValueOnce({ rowCount: 0 }).mockResolvedValueOnce({ rowCount: 1, rows: [{}] }).mockResolvedValueOnce({ rowCount: 1 });
    await expect(issueInvoice(body, 'admin', '127.0.0.1')).rejects.toMatchObject({ status: 409 });
});

test('invoice endpoints require authentication', async () => {
    const express = require('express');
    const request = require('supertest');
    const app = express(); app.use(express.json()); app.use('/admin', require('../routes/adminRoutes'));
    for (const path of ['/admin/invoices/' + body.service_id, '/admin/subscribers/' + body.service_id + '/invoices']) {
        expect((await request(app).get(path)).status).toBe(401);
    }
    expect((await request(app).post('/admin/invoices').send(body)).status).toBe(401);
    expect(withTransaction).not.toHaveBeenCalled();
});
