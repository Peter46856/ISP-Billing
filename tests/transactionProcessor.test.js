jest.mock('../services/mpesaReceiptClaims',()=>({claimReceipt:jest.fn().mockResolvedValue()}));
'use strict';
jest.mock('../db', () => ({ query: jest.fn(), withTransaction: jest.fn() }));
jest.mock('../services/voucherGenerator', () => ({ generateUniqueVoucherCredentials: jest.fn().mockResolvedValue({ username: 'voucher', password: 'secret' }) }));
const { query, withTransaction } = require('../db');
const { finalizeTransaction } = require('../services/transactionProcessor');
const callback = { referenceId: 'checkout', newReferenceId: 'receipt', provider: 'MPESA_DARAJA', isSuccess: true, amount: 20, phone: '254712345678', rawPayload: {} };
let client;
beforeEach(() => {
    jest.clearAllMocks();
    client = { query: jest.fn() };
    withTransaction.mockImplementation(fn => fn(client));
});
function setupSuccess(overrides = {}) {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'tx', status: 'PENDING', amount: '20', phone: callback.phone, ...overrides }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 1, price_kes: 20, plan_name: 'Basic', session_duration_mins: 60 }] })
        .mockResolvedValueOnce({ rowCount: 1 })
        .mockResolvedValueOnce({ rows: [{ expires_at: new Date() }] })
        .mockResolvedValueOnce({ rows: [{ id: 'user', username: 'voucher' }] })
        .mockResolvedValueOnce({ rowCount: 1 });
}
test('preserves checkout reference and atomically queues provisioning', async () => {
    setupSuccess();
    expect((await finalizeTransaction(callback)).status).toBe('SUCCESS');
    const update = client.query.mock.calls.find(([sql]) => sql.includes("status = 'SUCCESS'"));
    expect(update[0]).toContain('receipt_reference = $1');
    expect(update[0]).not.toContain(' reference_id =');
    expect(update[1][0]).toBe('receipt');
    expect(client.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO provisioning_queue'))).toBe(true);
    expect(query).not.toHaveBeenCalled();
});
test('duplicate success does not issue a second voucher or job', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'tx', status: 'SUCCESS' }] })
        .mockResolvedValueOnce({ rows: [{ username: 'voucher' }] });
    expect((await finalizeTransaction(callback)).status).toBe('ALREADY_PROCESSED');
    expect(client.query).toHaveBeenCalledTimes(2);
});
test('late failure cannot overwrite a settled payment', async () => {
    query.mockResolvedValueOnce({ rowCount: 0, rows: [] });
    expect((await finalizeTransaction({ ...callback, isSuccess: false })).status).toBe('IGNORED');
    expect(query.mock.calls[0][0]).toContain("status = 'PENDING'");
    expect(query.mock.calls[0][0]).toContain('provider = $4');
});
test.each([{ amount: NaN }, { amount: 1 }, { phone: '254711111111' }])('rejects mismatched payment details %p', async mismatch => {
    setupSuccess();
    await expect(finalizeTransaction({ ...callback, ...mismatch })).rejects.toThrow('Callback');
    expect(client.query).toHaveBeenCalledTimes(1);
});
