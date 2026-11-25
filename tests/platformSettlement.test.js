'use strict';

jest.mock('../db', () => ({ registryQuery: jest.fn(), registryTransaction: jest.fn() }));
jest.mock('axios', () => ({ get: jest.fn(), post: jest.fn() }));
jest.mock('../utils/crypto', () => ({ encryptSecret: jest.fn(), decryptSecret: jest.fn() }));

const { registryQuery, registryTransaction } = require('../db');
const { settleCallback } = require('../services/platformPayments');

const tenantId = '12345678-1234-4234-8234-123456789012';
const invoiceId = '22345678-1234-4234-8234-123456789012';
const attemptId = '32345678-1234-4234-8234-123456789012';
const callback = {
    Body: {
        stkCallback: {
            CheckoutRequestID: 'ws_CO_TEST',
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

test('platform settlement appends a receipt and never edits the issued invoice', async () => {
    const queries = [];
    const client = {
        query: jest.fn(async (text, params) => {
            queries.push({ text, params });
            if (text.includes('FROM platform.payment_attempts')) {
                return { rows: [{ id: attemptId, invoice_id: invoiceId, tenant_id: tenantId, status: 'PENDING', amount_minor: '50000', phone: '254712345678' }] };
            }
            if (text.includes('FROM platform.subscription_invoices')) return { rows: [{ id: invoiceId, total_minor: '50000' }] };
            if (text.includes('FROM platform.subscription_invoice_balances')) return { rows: [{ paid_minor: '0', outstanding_minor: '50000' }] };
            return { rows: [], rowCount: 1 };
        }),
    };
    registryTransaction.mockImplementation(async callbackFn => callbackFn(client));
    registryQuery.mockResolvedValue({ rows: [] });

    await expect(settleCallback(callback)).resolves.toEqual({ status: 'SUCCESS' });

    expect(queries.some(entry => /UPDATE\s+platform\.subscription_invoices/i.test(entry.text))).toBe(false);
    expect(queries.some(entry => /DELETE\s+FROM\s+platform\.subscription_invoices/i.test(entry.text))).toBe(false);
    const receipt = queries.find(entry => /INSERT INTO platform\.subscription_receipts/i.test(entry.text));
    expect(receipt.params).toEqual([tenantId, invoiceId, 'platform-stk:' + attemptId, 'QK123', '50000']);
    expect(queries.some(entry => /RECORD_PLATFORM_SUBSCRIPTION_RECEIPT/.test(entry.text))).toBe(true);
    expect(queries.some(entry => /UPDATE platform\.payment_attempts SET status='SUCCESS'/.test(entry.text))).toBe(true);
});

test('platform settlement refuses an amount that exceeds the derived outstanding balance', async () => {
    const queries = [];
    const client = {
        query: jest.fn(async (text) => {
            queries.push(text);
            if (text.includes('FROM platform.payment_attempts')) {
                return { rows: [{ id: attemptId, invoice_id: invoiceId, tenant_id: tenantId, status: 'PENDING', amount_minor: '50000', phone: '254712345678' }] };
            }
            if (text.includes('FROM platform.subscription_invoices')) return { rows: [{ id: invoiceId, total_minor: '50000' }] };
            if (text.includes('FROM platform.subscription_invoice_balances')) return { rows: [{ paid_minor: '40000', outstanding_minor: '10000' }] };
            return { rows: [], rowCount: 1 };
        }),
    };
    registryTransaction.mockImplementation(async callbackFn => callbackFn(client));

    await expect(settleCallback(callback)).rejects.toThrow(/balance changed/);
    expect(queries.some(text => /INSERT INTO platform\.subscription_receipts/i.test(text))).toBe(false);
});
