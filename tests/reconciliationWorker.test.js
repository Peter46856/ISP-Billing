'use strict';
jest.mock('../db', () => ({ query: jest.fn(), withTransaction: jest.fn() }));
jest.mock('../services/mikrotikService', () => ({ createOrUpdateMikrotikUser: jest.fn(), removeHotspotUser: jest.fn(), MikrotikApiError: class extends Error {} }));
const { query, withTransaction } = require('../db');
const { createOrUpdateMikrotikUser } = require('../services/mikrotikService');
const { claimDueJobs, processJob } = require('../workers/reconciliationWorker');
beforeEach(() => jest.clearAllMocks());
test('reclaims abandoned work with a fresh ownership token', async () => {
    const client = { query: jest.fn().mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'job' }] }).mockResolvedValueOnce({}).mockResolvedValueOnce({ rows: [{ id: 'job', claim_token: 'fresh' }] }) };
    withTransaction.mockImplementation(fn => fn(client));
    expect(await claimDueJobs()).toEqual([{ id: 'job', claim_token: 'fresh' }]);
    expect(client.query.mock.calls[0][0]).toContain("status = 'PROCESSING'");
    expect(client.query.mock.calls[0][0]).toContain('FOR UPDATE SKIP LOCKED');
    expect(client.query.mock.calls[1][0]).toContain('claim_token = gen_random_uuid()');
});
test('never reprovisions an expired voucher and fences completion by token', async () => {
    query.mockResolvedValue({ rowCount: 1 });
    await processJob({ id: 'job', claim_token: 'owner', operation: 'CREATE_OR_UPDATE', is_active: true, expires_at: '2020-01-01' });
    expect(createOrUpdateMikrotikUser).not.toHaveBeenCalled();
    expect(query.mock.calls[0][0]).toContain('claim_token = $2');
    expect(query.mock.calls[0][1]).toEqual(['job', 'owner']);
});
test('voucher retries use purchased limits without consulting a changed plan',async()=>{
 const {encryptSecret}=require('../utils/crypto');query.mockResolvedValue({rowCount:1});
 await processJob({id:'job',claim_token:'owner',hotspot_user_id:'voucher-id',operation:'CREATE_OR_UPDATE',is_active:true,expires_at:'2099-01-01',username:'voucher',encrypted_password:encryptSecret('access-password'),profile_name:'paid-profile',transaction_id:'paid-tx',purchased_duration_mins:60,purchased_data_cap_bytes:'123456789'});
 expect(createOrUpdateMikrotikUser).toHaveBeenCalledWith('voucher','access-password','paid-profile',60,'paid-tx','123456789');
 expect(query.mock.calls.some(([sql])=>sql.includes('JOIN pricing_plans'))).toBe(false);
});
