'use strict';

jest.mock('../db', () => ({ query: jest.fn(), withTransaction: jest.fn() }));
jest.mock('../services/serviceBilling', () => ({ reconcileAccess: jest.fn() }));

const crypto = require('crypto');
const { query, withTransaction } = require('../db');
const { reconcileAccess } = require('../services/serviceBilling');
const { issueCreditNote, listForInvoice, listForSubscriber } = require('../services/creditNotes');

const invoiceId = '12345678-1234-4234-8234-123456789014';
const subscriberId = '12345678-1234-4234-8234-123456789015';
const body = {
    invoice_id: invoiceId,
    request_key: 'credit-note-1',
    category: 'GOODWILL',
    amount_minor: '2500',
    reason: 'Approved goodwill credit after service outage',
};
let client;

function hashFor(payload = body) {
    return crypto.createHash('sha256')
        .update(JSON.stringify([invoiceId.toLowerCase(), payload.category, payload.amount_minor, payload.reason.trim()]))
        .digest('hex');
}

beforeEach(() => {
    jest.resetAllMocks();
    client = { query: jest.fn() };
    withTransaction.mockImplementation(fn => fn(client));
    reconcileAccess.mockResolvedValue();
});

test.each([
    [{ request_key: 'has space' }],
    [{ category: 'REFUND' }],
    [{ amount_minor: '0' }],
    [{ amount_minor: 2500 }],
    [{ reason: 'too short' }],
])('invalid credit note input is rejected before the database %p', async patch => {
    await expect(issueCreditNote(invoiceId, { ...body, ...patch }, 'operator', '127.0.0.1')).rejects.toMatchObject({ status: 400 });
    expect(withTransaction).not.toHaveBeenCalled();
});

test('an invalid invoice identifier is rejected before the database', async () => {
    await expect(issueCreditNote('not-a-uuid', body, 'operator', null)).rejects.toMatchObject({ status: 400 });
    expect(withTransaction).not.toHaveBeenCalled();
});

test('issuing a credit note appends an immutable entry, audits it and re-evaluates access', async () => {
    client.query
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: invoiceId, subscriber_id: subscriberId, service_id: 'svc-1', invoice_number: 42 }] })
        .mockResolvedValueOnce({ rows: [{ outstanding_minor: '10000' }] })
        .mockResolvedValueOnce({ rows: [{ id: 'credit-1' }] })
        .mockResolvedValueOnce({});

    const result = await issueCreditNote(invoiceId, body, 'operator', '127.0.0.1');
    expect(result.replayed).toBe(false);
    expect(result.creditNote).toEqual({ id: 'credit-1' });
    const insert = client.query.mock.calls.find(call => String(call[0]).includes('INSERT INTO billing_credit_notes'));
    expect(insert[1]).toEqual([subscriberId, 'svc-1', invoiceId, body.request_key, hashFor(), 'GOODWILL', '2500', body.reason]);
    const audit = client.query.mock.calls.find(call => String(call[0]).includes('INSERT INTO admin_audit_log'));
    expect(audit[0]).toContain('ISSUE_CREDIT_NOTE');
    expect(audit[1][0]).toBe('operator');
    expect(audit[1][2]).toContain('"category":"GOODWILL"');
    expect(reconcileAccess).toHaveBeenCalledWith('svc-1');
});

test('an exact retry returns the original note without changing access again', async () => {
    const original = { id: 'credit-1', request_key: body.request_key, request_hash: hashFor() };
    client.query
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ rowCount: 1, rows: [original] });

    const result = await issueCreditNote(invoiceId, body, 'operator', null);
    expect(result).toEqual({ creditNote: original, replayed: true });
    expect(client.query).toHaveBeenCalledTimes(2);
    expect(reconcileAccess).not.toHaveBeenCalled();
});

test('reusing a request key with different details conflicts', async () => {
    client.query
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ request_hash: hashFor({ ...body, amount_minor: '9000' }) }] });
    await expect(issueCreditNote(invoiceId, body, 'operator', null)).rejects.toMatchObject({ status: 409 });
    expect(reconcileAccess).not.toHaveBeenCalled();
});

test('a credit note cannot exceed the outstanding balance', async () => {
    client.query
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: invoiceId, subscriber_id: subscriberId, service_id: 'svc-1', invoice_number: 42 }] })
        .mockResolvedValueOnce({ rows: [{ outstanding_minor: '1000' }] });
    await expect(issueCreditNote(invoiceId, body, 'operator', null)).rejects.toThrow('outstanding balance');
    expect(client.query.mock.calls.some(call => String(call[0]).includes('INSERT INTO billing_credit_notes'))).toBe(false);
    expect(reconcileAccess).not.toHaveBeenCalled();
});

test('an unknown invoice is rejected without writing a note', async () => {
    client.query
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rowCount: 0 });
    await expect(issueCreditNote(invoiceId, body, 'operator', null)).rejects.toMatchObject({ status: 404 });
});

test('an audit failure propagates so the credit note transaction cannot commit', async () => {
    client.query
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: invoiceId, subscriber_id: subscriberId, service_id: 'svc-1', invoice_number: 42 }] })
        .mockResolvedValueOnce({ rows: [{ outstanding_minor: '10000' }] })
        .mockResolvedValueOnce({ rows: [{ id: 'credit-1' }] })
        .mockRejectedValueOnce(new Error('audit unavailable'));
    await expect(issueCreditNote(invoiceId, body, 'operator', null)).rejects.toThrow('audit unavailable');
    expect(reconcileAccess).not.toHaveBeenCalled();
});

test('credit note history is bounded and derives the parent from the route', async () => {
    query.mockResolvedValue({ rows: [{ id: 'credit-1' }] });
    expect((await listForInvoice(invoiceId, { limit: '10', offset: '5' })).rows).toEqual([{ id: 'credit-1' }]);
    expect(query.mock.calls[0][1]).toEqual([invoiceId, 10, 5]);
    expect((await listForSubscriber(subscriberId, {})).rows).toEqual([{ id: 'credit-1' }]);
    expect(query.mock.calls[1][1]).toEqual([subscriberId, 50, 0]);
    await expect(listForInvoice('bad', {})).rejects.toMatchObject({ status: 400 });
    await expect(listForSubscriber(subscriberId, { limit: '900' })).rejects.toMatchObject({ status: 400 });
});

test('credit note endpoints require authentication', async () => {
    const express = require('express'), request = require('supertest');
    const app = express(); app.use(express.json()); app.use('/admin', require('../routes/adminRoutes'));
    expect((await request(app).post('/admin/credit-notes').send(body)).status).toBe(401);
    expect((await request(app).get('/admin/invoices/' + invoiceId + '/credit-notes')).status).toBe(401);
    expect((await request(app).get('/admin/subscribers/' + subscriberId + '/credit-notes')).status).toBe(401);
});
