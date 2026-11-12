'use strict';
jest.mock('../db', () => ({ query: jest.fn(), withTransaction: jest.fn() }));
jest.mock('../services/accessReaction', () => ({ reactToServicePayment: jest.fn() }));
const { withTransaction } = require('../db');
const { reactToServicePayment } = require('../services/accessReaction');
const { recordReceipt, allocatePayment } = require('../services/paymentAllocation');
const id = '12345678-1234-4234-8234-123456789012';
const other = '12345678-1234-4234-8234-123456789013';
const allocation = { receipt_id: id, invoice_id: other, request_key: 'allocate-1', amount_minor: '500', reason: 'Confirmed invoice payment' };
const cash = { subscriber_id: id, source: 'CASH_MANUAL', external_reference: 'CASH-1', amount_minor: '1000', reason: 'Cash counted by operator' };
let client;
beforeEach(() => { jest.resetAllMocks(); client = { query: jest.fn() }; withTransaction.mockImplementation(fn => fn(client)); });
test.each([{ amount_minor: 500 }, { amount_minor: '0' }, { amount_minor: '-1' }, { amount_minor: '5.00' }, { amount_minor: '1000000000000' }, { receipt_id: [id] }, { reason: 'short' }])('invalid allocation rejected before database %p', async patch => {
    await expect(allocatePayment({ ...allocation, ...patch }, 'operator', '127.0.0.1')).rejects.toMatchObject({ status: 400 });
    expect(withTransaction).not.toHaveBeenCalled();
});
function setup(unallocated = '1000', outstanding = '1000', subscriber = id) {
    client.query.mockResolvedValueOnce({}).mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ subscriber_id: id }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ subscriber_id: subscriber, service_id: 'svc' }] })
        .mockResolvedValueOnce({ rows: [{ unallocated_minor: unallocated, outstanding_minor: outstanding }] });
}
test('partial allocation locks receipt then invoice, checks current balances, clears the reversal hold and audits', async () => {
    setup(); client.query.mockResolvedValueOnce({ rows: [{ id: other }] }).mockResolvedValueOnce({}).mockResolvedValueOnce({});
    expect((await allocatePayment(allocation, 'operator', '127.0.0.1')).replayed).toBe(false);
    expect(client.query.mock.calls[2][0]).toContain('billing_receipts');
    expect(client.query.mock.calls[3][0]).toContain('billing_invoices');
    expect(client.query.mock.calls[6][0]).toContain('billing_receipt_auto_holds');
    expect(client.query.mock.calls[7][1][1]).toBe('ALLOCATE_INVOICE_PAYMENT');
    expect(reactToServicePayment).toHaveBeenCalledWith('svc');
});
test('a replayed allocation does not queue another access change', async () => {
    client.query.mockResolvedValueOnce({}).mockResolvedValueOnce({ rowCount: 1, rows: [{ ...allocation, id }] });
    expect((await allocatePayment(allocation, 'operator', '127.0.0.1')).replayed).toBe(true);
    expect(reactToServicePayment).not.toHaveBeenCalled();
});
test.each([['499', '1000'], ['1000', '499']])('rejects allocation above available funds or invoice balance', async (unallocated, outstanding) => {
    setup(unallocated, outstanding);
    await expect(allocatePayment(allocation, 'operator', '127.0.0.1')).rejects.toMatchObject({ status: 409 });
    expect(client.query).toHaveBeenCalledTimes(5);
});
test('rejects cross-subscriber allocation', async () => {
    setup('1000', '1000', other);
    await expect(allocatePayment(allocation, 'operator', '127.0.0.1')).rejects.toMatchObject({ status: 409 });
});
test('same-key allocation replays and changed details conflict', async () => {
    client.query.mockResolvedValueOnce({}).mockResolvedValueOnce({ rowCount: 1, rows: [{ ...allocation, id }] });
    expect((await allocatePayment(allocation, 'operator', '127.0.0.1')).replayed).toBe(true);
    client.query.mockResolvedValueOnce({}).mockResolvedValueOnce({ rowCount: 1, rows: [{ ...allocation, amount_minor: '400' }] });
    await expect(allocatePayment(allocation, 'operator', '127.0.0.1')).rejects.toMatchObject({ status: 409 });
});
test('audit error prevents successful allocation', async () => {
    setup(); client.query.mockResolvedValueOnce({ rows: [{ id }] }).mockRejectedValueOnce(new Error('audit unavailable'));
    await expect(allocatePayment(allocation, 'operator', '127.0.0.1')).rejects.toThrow('audit unavailable');
});
test('cash receipt is audited and amount is an exact string', async () => {
    client.query.mockResolvedValueOnce({}).mockResolvedValueOnce({ rowCount: 0 }).mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce({ rows: [{ id }] }).mockResolvedValueOnce({});
    expect((await recordReceipt(cash, 'operator', '127.0.0.1')).replayed).toBe(false);
    expect(client.query.mock.calls[3][1][4]).toBe('1000');
    expect(client.query.mock.calls[4][1][1]).toBe('RECORD_BILLING_RECEIPT');
});
test.each(['PENDING', 'FAILED', 'REVERSED'])('unsuccessful %s transaction cannot fund invoice', async status => {
    client.query.mockResolvedValueOnce({}).mockResolvedValueOnce({ rowCount: 0 }).mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce({ rowCount: 1, rows: [{ status }] });
    await expect(recordReceipt({ ...cash, source: 'TRANSACTION', amount_minor: undefined, transaction_id: other }, 'operator', '127.0.0.1')).rejects.toMatchObject({ status: 409 });
});
test('voucher-backed transaction cannot be spent twice', async () => {
    client.query.mockResolvedValueOnce({}).mockResolvedValueOnce({ rowCount: 0 }).mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce({ rowCount: 1, rows: [{ status: 'SUCCESS', reference_id: cash.external_reference }] }).mockResolvedValueOnce({ rowCount: 1 });
    await expect(recordReceipt({ ...cash, source: 'TRANSACTION', amount_minor: undefined, transaction_id: other }, 'operator', '127.0.0.1')).rejects.toThrow('already funds');
});
test('allocation and receipt HTTP endpoints require authentication', async () => {
    const express = require('express'), request = require('supertest');
    const app = express(); app.use(express.json()); app.use('/admin', require('../routes/adminRoutes'));
    expect((await request(app).post('/admin/billing-receipts').send(cash)).status).toBe(401);
    expect((await request(app).post('/admin/invoices/' + other + '/allocations').send(allocation)).status).toBe(401);
    expect((await request(app).get('/admin/invoices/' + other + '/allocations')).status).toBe(401);
    expect((await request(app).get('/admin/subscribers/' + id + '/receipts')).status).toBe(401);
});
