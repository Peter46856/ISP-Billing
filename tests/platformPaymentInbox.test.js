'use strict';

jest.mock('../db', () => ({
    query: jest.fn(),
    withTransaction: jest.fn(),
    registryQuery: jest.fn(),
    registryTransaction: jest.fn(),
}));
jest.mock('../utils/tenantContext', () => ({
    enabled: jest.fn(() => true),
    currentTenant: jest.fn(() => null),
}));
jest.mock('../services/platformPayments', () => ({ settleCallback: jest.fn() }));

const { registryQuery, registryTransaction } = require('../db');
const tenantContext = require('../utils/tenantContext');
const { settleCallback } = require('../services/platformPayments');
const { receivePlatformPaymentEvent } = require('../services/platformPaymentEventInbox');
const { runPlatformPaymentEventPass } = require('../workers/paymentEventWorker');

const payload = {
    Body: {
        stkCallback: {
            CheckoutRequestID: 'ws_CO_PLATFORM',
            ResultCode: 0,
            CallbackMetadata: {
                Item: [
                    { Name: 'Amount', Value: 500 },
                    { Name: 'PhoneNumber', Value: '254712345678' },
                    { Name: 'MpesaReceiptNumber', Value: 'QK123' },
                ],
            },
        },
    },
};

function response() {
    return {
        statusCode: null,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(value) { this.body = value; return this; },
    };
}

let client;
beforeEach(() => {
    jest.clearAllMocks();
    tenantContext.enabled.mockReturnValue(true);
    tenantContext.currentTenant.mockReturnValue(null);
    client = { query: jest.fn() };
    registryTransaction.mockImplementation(fn => fn(client));
});

test('persists the callback durably without settling inline', async () => {
    registryQuery.mockResolvedValue({ rowCount: 1 });
    const res = response();

    await receivePlatformPaymentEvent({ body: payload }, res);

    expect(res.statusCode).toBe(200);
    expect(registryQuery.mock.calls[0][0]).toContain('ON CONFLICT');
    expect(registryQuery.mock.calls[0][1][0]).toMatch(/^[a-f0-9]{64}$/);
    expect(settleCallback).not.toHaveBeenCalled();
});

test('returns a retryable error when the inbox is unavailable', async () => {
    registryQuery.mockRejectedValue(new Error('offline'));
    const res = response();

    await receivePlatformPaymentEvent({ body: payload }, res);

    expect(res.statusCode).toBe(503);
});

test('settles a stored platform event and marks it processed', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'evt', payload, attempts: 0 }] })
        .mockResolvedValueOnce({ rowCount: 1 });
    settleCallback.mockResolvedValue({ status: 'SUCCESS' });

    await runPlatformPaymentEventPass();

    expect(client.query.mock.calls[1][1]).toEqual(['PROCESSED', 1, null, 'evt']);
});

test('quarantines a validation mismatch for operator review', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'evt', payload, attempts: 0 }] })
        .mockResolvedValueOnce({ rowCount: 1 });
    settleCallback.mockRejectedValue(Object.assign(new Error('callback does not match'), { status: 409 }));

    await runPlatformPaymentEventPass();

    expect(client.query.mock.calls[1][1][0]).toBe('REVIEW');
});

test('retries transient settlement failures and escalates after eight attempts', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'evt', payload, attempts: 0 }] })
        .mockResolvedValueOnce({ rowCount: 1 });
    settleCallback.mockRejectedValue(Object.assign(new Error('provider unavailable'), { status: 503 }));
    await runPlatformPaymentEventPass();
    expect(client.query.mock.calls[1][1][0]).toBe('PENDING');

    jest.clearAllMocks();
    registryTransaction.mockImplementation(fn => fn(client));
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'evt', payload, attempts: 7 }] })
        .mockResolvedValueOnce({ rowCount: 1 });
    settleCallback.mockRejectedValue(Object.assign(new Error('provider unavailable'), { status: 503 }));
    await runPlatformPaymentEventPass();
    expect(client.query.mock.calls[1][1][0]).toBe('REVIEW');
});

test('does nothing when tenancy is disabled', async () => {
    tenantContext.enabled.mockReturnValue(false);
    await runPlatformPaymentEventPass();
    expect(registryTransaction).not.toHaveBeenCalled();
});
