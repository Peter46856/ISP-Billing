'use strict';
jest.mock('axios', () => ({ get: jest.fn(), post: jest.fn() }));
jest.mock('../config/env', () => ({ mpesa: { shortcode: '123456', passkey: 'passkey', consumerKey: 'key', consumerSecret: 'secret', baseUrl: 'https://sandbox.safaricom.co.ke' } }));
const axios = require('axios');
const { queryStkStatus } = require('../services/mpesaService');
beforeEach(() => { jest.clearAllMocks(); axios.get.mockResolvedValue({ data: { access_token: 'token', expires_in: 3600 } }); });
test('queries the official STK query endpoint and returns only permitted evidence', async () => {
    axios.post.mockResolvedValue({ data: { CheckoutRequestID: 'checkout', ResultCode: 0, ResultDesc: 'Success', Password: 'must-not-store' } });
    expect(await queryStkStatus('checkout')).toEqual({ checkout_reference: 'checkout', result_code: '0', result_description: 'Success' });
    expect(axios.post).toHaveBeenCalledWith('https://sandbox.safaricom.co.ke/mpesa/stkpushquery/v1/query', expect.objectContaining({ BusinessShortCode: '123456', CheckoutRequestID: 'checkout', Timestamp: expect.stringMatching(/^\d{14}$/) }), expect.objectContaining({ timeout: 15000 }));
});
test.each([{ CheckoutRequestID: 'wrong', ResultCode: 0 }, { CheckoutRequestID: 'checkout', ResponseCode: '0' }, { CheckoutRequestID: 'checkout', ResultCode: '' }])('rejects mismatched or incomplete evidence %p', async data => {
    axios.post.mockResolvedValue({ data });
    await expect(queryStkStatus('checkout')).rejects.toThrow('incomplete evidence');
});
test('does not expose HTTP request credentials in errors', async () => {
    axios.post.mockRejectedValue(new Error('secret bearer token'));
    await expect(queryStkStatus('checkout')).rejects.toThrow('M-Pesa status query failed');
});
