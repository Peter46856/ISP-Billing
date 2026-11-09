'use strict';
jest.mock('../db', () => ({ query: jest.fn(), withTransaction: jest.fn() }));
jest.mock('../services/transactionProcessor', () => ({ finalizeTransaction: jest.fn() }));
const express = require('express');
const request = require('supertest');
const { query, withTransaction } = require('../db');
const { finalizeTransaction } = require('../services/transactionProcessor');
const { canonicalJson } = require('../services/paymentEventInbox');
const { handleMpesaWebhook, handleAggregatorWebhook } = require('../controllers/webhookController');
const { runPaymentEventPass } = require('../workers/paymentEventWorker');
const adminRoutes = require('../routes/adminRoutes');
const { listPaymentEvents } = require('../controllers/adminController');
const payload = { Body: { stkCallback: { CheckoutRequestID: 'checkout', ResultCode: 0,
    CallbackMetadata: { Item: [{ Name: 'Amount', Value: 20 }, { Name: 'PhoneNumber', Value: '254712345678' }, { Name: 'MpesaReceiptNumber', Value: 'receipt' }] } } } };
let client;
beforeEach(() => {
    jest.resetAllMocks();
    client = { query: jest.fn() };
    withTransaction.mockImplementation(fn => fn(client));
});
function app() {
    const app = express();
    app.use(express.json());
    app.post('/mpesa', handleMpesaWebhook);
    app.post('/aggregator', handleAggregatorWebhook);
    app.use('/admin', adminRoutes);
    return app;
}
function event(data = payload, attempts = 0, provider = 'MPESA_DARAJA') {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'event', provider, payload: data, attempts }] })
        .mockResolvedValueOnce({ rowCount: 1 });
}
test('acknowledges only durable storage, without settling inline', async () => {
    query.mockResolvedValue({ rowCount: 1 });
    expect((await request(app()).post('/mpesa').send(payload)).status).toBe(200);
    expect(query.mock.calls[0][0]).toContain('ON CONFLICT');
    expect(finalizeTransaction).not.toHaveBeenCalled();
});
test('unavailable inbox returns retryable error', async () => {
    query.mockRejectedValue(new Error('offline'));
    expect((await request(app()).post('/mpesa').send(payload)).status).toBe(503);
});
test('canonical deduplication ignores object-key order but preserves array order', () => {
    expect(canonicalJson({ b: [1, 2], a: 3 })).toBe(canonicalJson({ a: 3, b: [1, 2] }));
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
});
test('successful and duplicate settlement finish an inbox event', async () => {
    event();
    finalizeTransaction.mockResolvedValue({ status: 'ALREADY_PROCESSED' });
    await runPaymentEventPass();
    expect(client.query.mock.calls[1][1][0]).toBe('PROCESSED');
    expect(finalizeTransaction).toHaveBeenCalledWith(expect.objectContaining({ referenceId: 'checkout', newReferenceId: 'receipt', amount: 20 }));
});
test('early callback or transient processing failure stays pending', async () => {
    event();
    finalizeTransaction.mockRejectedValue(new Error('No pending transaction found'));
    await runPaymentEventPass();
    expect(client.query.mock.calls[1][1]).toEqual(['PENDING', 1, expect.stringContaining('No pending transaction'), 'event']);
});
test('exhausted retries become visible review exceptions', async () => {
    event(payload, 7);
    finalizeTransaction.mockRejectedValue(new Error('Amount mismatch'));
    await runPaymentEventPass();
    expect(client.query.mock.calls[1][1][0]).toBe('REVIEW');
});
test('malformed stored callback is quarantined without settlement', async () => {
    event({ Body: { stkCallback: { CheckoutRequestID: 'checkout' } } });
    await runPaymentEventPass();
    expect(client.query.mock.calls[1][1][0]).toBe('REVIEW');
    expect(finalizeTransaction).not.toHaveBeenCalled();
});
test('reversal requires review without changing settled transaction', async () => {
    event({ data: { reference: 'checkout', amount: 20, status: 'reversed' } }, 0, 'AIRTEL_MONEY');
    await runPaymentEventPass();
    expect(client.query.mock.calls[1][1][0]).toBe('REVIEW');
    expect(finalizeTransaction).not.toHaveBeenCalled();
});
test('inbox update failure propagates to the transaction wrapper for rollback', async () => {
    event();
    finalizeTransaction.mockResolvedValue({ status: 'SUCCESS' });
    client.query.mockReset().mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'event', provider: 'MPESA_DARAJA', payload, attempts: 0 }] }).mockRejectedValueOnce(new Error('commit connection lost'));
    await expect(runPaymentEventPass()).rejects.toThrow('commit connection lost');
});
test('exception list requires admin authentication', async () => {
    expect((await request(app()).get('/admin/payment-events')).status).toBe(401);
    expect(query).not.toHaveBeenCalled();
});
test('operator listing excludes raw payload and defaults to review', async () => {
    query.mockResolvedValue({ rows: [] });
    const res = { json: jest.fn() };
    await listPaymentEvents({ query: {} }, res);
    expect(query.mock.calls[0][1]).toEqual(['REVIEW']);
    expect(query.mock.calls[0][0]).not.toContain('payload');
    expect(res.json).toHaveBeenCalledWith({ events: [] });
});
