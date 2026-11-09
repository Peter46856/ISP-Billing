'use strict';

jest.mock('axios', () => ({ get: jest.fn(), post: jest.fn() }));
jest.mock('../db', () => ({ query: jest.fn() }));
jest.mock('../services/tenantGateways', () => ({
    gateway: jest.fn().mockResolvedValue({
        consumerKey: 'key',
        consumerSecret: 'secret',
        shortcode: '123456',
        passkey: 'passkey',
        callbackUrl: 'https://billing.example.com/webhooks/mpesa',
        baseUrl: 'https://sandbox.safaricom.co.ke',
    }),
}));

const axios = require('axios');
const { query } = require('../db');
const { initiateStkPush } = require('../services/mpesaService');

const args = { planId: 7, amount: 20, phone: '254712345678' };

beforeEach(() => {
    jest.clearAllMocks();
    axios.get.mockResolvedValue({ data: { access_token: 'token', expires_in: 3600 } });
});

test('reserves the transaction row before calling Daraja', async () => {
    query
        .mockResolvedValueOnce({ rows: [{ id: 'tx-1' }] })
        .mockResolvedValueOnce({ rowCount: 1 });
    axios.post.mockImplementation(async () => {
        // The row must already exist when the STK prompt is sent.
        expect(query.mock.calls[0][0]).toContain('INSERT INTO transactions');
        expect(query.mock.calls[0][1][0]).toMatch(/^STK-/);
        return { data: { ResponseCode: '0', CheckoutRequestID: 'ws_CO_1', MerchantRequestID: 'merchant-1' } };
    });

    const result = await initiateStkPush(args);

    expect(result).toEqual({ checkoutRequestId: 'ws_CO_1', merchantRequestId: 'merchant-1' });
    expect(query.mock.calls[1][0]).toContain('UPDATE transactions SET reference_id');
    expect(query.mock.calls[1][1]).toEqual(['ws_CO_1', 'tx-1']);
});

test('never contacts Daraja when the payment row cannot be reserved', async () => {
    query.mockRejectedValueOnce(new Error('database offline'));

    await expect(initiateStkPush(args)).rejects.toThrow('Could not start the payment');
    expect(axios.post).not.toHaveBeenCalled();
});

test('marks the reserved row FAILED when Daraja rejects the prompt', async () => {
    query
        .mockResolvedValueOnce({ rows: [{ id: 'tx-2' }] })
        .mockResolvedValueOnce({ rowCount: 1 });
    axios.post.mockRejectedValue({ response: { data: { errorMessage: 'Invalid phone' } } });

    await expect(initiateStkPush(args)).rejects.toThrow('Invalid phone');
    expect(query.mock.calls[1][0]).toContain("status = 'FAILED'");
    expect(query.mock.calls[1][1]).toEqual(['tx-2']);
});

test('does not send an STK prompt when the payment gateway is not configured', async () => {
    require('../services/tenantGateways').gateway.mockResolvedValueOnce({
        shortcode: '',
        callbackUrl: '',
        baseUrl: 'https://sandbox.safaricom.co.ke',
    });

    await expect(initiateStkPush(args)).rejects.toThrow('not configured');
    expect(query).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
});
