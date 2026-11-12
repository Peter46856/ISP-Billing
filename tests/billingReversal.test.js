'use strict';

jest.mock('../db', () => ({ withTransaction: jest.fn() }));
jest.mock('../services/serviceBilling', () => ({ reconcileAccess: jest.fn() }));
const { withTransaction } = require('../db');
const { reconcileAccess } = require('../services/serviceBilling');
const { reverseAllocation, reverseReceipt } = require('../services/billingReversal');

const allocationId = '12345678-1234-4234-8234-123456789012';
const receiptId = '12345678-1234-4234-8234-123456789013';
const invoiceId = '12345678-1234-4234-8234-123456789014';
const body = { request_key: 'reverse-1', reason: 'Operator recorded the wrong invoice' };
let client;

beforeEach(() => {
    jest.resetAllMocks();
    client = { query: jest.fn() };
    withTransaction.mockImplementation(fn => fn(client));
    reconcileAccess.mockResolvedValue();
});

test.each([
    [{ reason: 'short' }],
    [{ request_key: 'has space', reason: 'A long enough reason' }],
    [{ request_key: 'ok', reason: '   ' }],
])('invalid reversal input is rejected before the database %p', async patch => {
    await expect(reverseAllocation(allocationId, { ...body, ...patch }, 'operator', '127.0.0.1')).rejects.toMatchObject({ status: 400 });
    expect(withTransaction).not.toHaveBeenCalled();
});

test('invalid identifiers are rejected before the database', async () => {
    await expect(reverseAllocation('not-a-uuid', body, 'operator', null)).rejects.toMatchObject({ status: 400 });
    await expect(reverseReceipt('not-a-uuid', body, 'operator', null)).rejects.toMatchObject({ status: 400 });
    expect(withTransaction).not.toHaveBeenCalled();
});

test('reversing an allocation appends a full-value entry, pauses automatic allocation and re-evaluates access', async () => {
    client.query
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: allocationId, receipt_id: receiptId, invoice_id: invoiceId, amount_minor: '500', service_id: 'svc' }] })
        .mockResolvedValueOnce({ rowCount: 1 })
        .mockResolvedValueOnce({ rowCount: 1 })
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rows: [{ id: 'reversal-1' }] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

    const result = await reverseAllocation(allocationId, body, 'operator', '127.0.0.1');
    expect(result.replayed).toBe(false);
    expect(result).not.toHaveProperty('service_id');
    const insert = client.query.mock.calls.find(call => String(call[0]).includes('INSERT INTO billing_reversals'));
    expect(insert[1]).toEqual([allocationId, receiptId, invoiceId, body.request_key, '500', body.reason]);
    expect(client.query.mock.calls.some(call => String(call[0]).includes('billing_receipt_auto_holds'))).toBe(true);
    const audit = client.query.mock.calls.find(call => String(call[0]).includes('INSERT INTO admin_audit_log'));
    expect(audit[1][1]).toBe('REVERSE_INVOICE_ALLOCATION');
    expect(reconcileAccess).toHaveBeenCalledWith('svc');
});

test('a replayed reversal returns the original entry and does not change access again', async () => {
    client.query
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ kind: 'ALLOCATION', allocation_id: allocationId, receipt_id: receiptId, reason: body.reason }] });

    expect((await reverseAllocation(allocationId, body, 'operator', null)).replayed).toBe(true);
    expect(client.query).toHaveBeenCalledTimes(2);
    expect(reconcileAccess).not.toHaveBeenCalled();
});

test('the same key with different details conflicts', async () => {
    client.query
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ kind: 'ALLOCATION', allocation_id: allocationId, receipt_id: receiptId, reason: 'A different reason entirely' }] });
    await expect(reverseAllocation(allocationId, body, 'operator', null)).rejects.toMatchObject({ status: 409 });
});

test('an allocation cannot be reversed twice', async () => {
    client.query
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: allocationId, receipt_id: receiptId, invoice_id: invoiceId, amount_minor: '500', service_id: 'svc' }] })
        .mockResolvedValueOnce({ rowCount: 1 })
        .mockResolvedValueOnce({ rowCount: 1 })
        .mockResolvedValueOnce({ rowCount: 1 });
    await expect(reverseAllocation(allocationId, body, 'operator', null)).rejects.toMatchObject({ status: 409 });
    expect(reconcileAccess).not.toHaveBeenCalled();
});

test('a receipt with live allocations must be reversed allocation-first', async () => {
    client.query
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: receiptId, amount_minor: '1000' }] })
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rows: [{ allocated_minor: '500', unallocated_minor: '500' }] });
    await expect(reverseReceipt(receiptId, body, 'operator', null)).rejects.toThrow('allocations');
});

test('an unallocated receipt is reversed for its full value', async () => {
    client.query
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: receiptId, amount_minor: '1000' }] })
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rows: [{ allocated_minor: '0', unallocated_minor: '1000' }] })
        .mockResolvedValueOnce({ rows: [{ id: 'reversal-2' }] })
        .mockResolvedValueOnce({});

    const result = await reverseReceipt(receiptId, body, 'operator', null);
    expect(result.replayed).toBe(false);
    const insert = client.query.mock.calls.find(call => String(call[0]).includes('INSERT INTO billing_reversals'));
    expect(insert[1]).toEqual([receiptId, body.request_key, '1000', body.reason]);
    expect(reconcileAccess).not.toHaveBeenCalled();
});

test('reversal endpoints require authentication', async () => {
    const express = require('express'), request = require('supertest');
    const app = express(); app.use(express.json()); app.use('/admin', require('../routes/adminRoutes'));
    expect((await request(app).post('/admin/allocations/' + allocationId + '/reverse').send(body)).status).toBe(401);
    expect((await request(app).post('/admin/billing-receipts/' + receiptId + '/reverse').send(body)).status).toBe(401);
});
