'use strict';
jest.mock('axios', () => ({ create: jest.fn() }));
const axios = require('axios');
const { encryptSecret } = require('../utils/crypto');
const { applyPppoePolicy } = require('../services/pppoeProvisioning');
const config = { service_id: 'svc', host: 'router.example', port: 443, api_username: 'api', nas_password: encryptSecret('router-secret'), username: 'subscriber', encrypted_password: encryptSecret('subscriber-secret'), profile_name: 'plan-1', expected_rate: '2M/2M' };
let request;
beforeEach(() => { jest.clearAllMocks(); request = jest.fn().mockResolvedValue(reply([])); axios.create.mockReturnValue({ request }); });
function reply(data) { return { data }; }
const owned = { '.id': '*1', name: 'subscriber', service: 'pppoe', comment: 'billing-service:svc' };
const profiles = [{ name: 'plan-1', 'only-one': 'yes', 'rate-limit': '2M/2M' }];
test('creates a managed PPPoE secret using PUT and verified HTTPS', async () => {
    request.mockResolvedValueOnce(reply([])).mockResolvedValueOnce(reply(profiles)).mockResolvedValueOnce(reply({}));
    await applyPppoePolicy(config, 'ENABLE');
    expect(axios.create.mock.calls[0][0]).toMatchObject({ baseURL: 'https://router.example:443/rest', maxRedirects: 0 });
    expect(axios.create.mock.calls[0][0].httpsAgent).toBeUndefined();
    expect(request.mock.calls[2][0]).toMatchObject({ method: 'put', url: '/ppp/secret', data: { name: 'subscriber', service: 'pppoe', disabled: 'no', password: 'subscriber-secret', comment: 'billing-service:svc' } });
});
test('replayed enable updates only the owned secret', async () => {
    request.mockResolvedValueOnce(reply([owned])).mockResolvedValueOnce(reply(profiles)).mockResolvedValueOnce(reply({}));
    await applyPppoePolicy(config, 'ENABLE');
    expect(request.mock.calls[2][0].method).toBe('patch');
    expect(request.mock.calls[2][0].url).toBe('/ppp/secret/*1');
});
test('foreign accounts are never overwritten or disabled', async () => {
    request.mockResolvedValueOnce(reply([{ ...owned, comment: 'manual-account' }]));
    await expect(applyPppoePolicy(config, 'DISABLE')).rejects.toThrow('not owned');
    expect(request).toHaveBeenCalledTimes(1);
});
test.each([[{ name: 'plan-1', 'only-one': 'no', 'rate-limit': '2M/2M' }], [{ name: 'plan-1', 'only-one': 'yes', 'rate-limit': '50M/50M' }]])('rejects incorrect profile policy %p', async profile => {
    request.mockResolvedValueOnce(reply([])).mockResolvedValueOnce(reply(profile));
    await expect(applyPppoePolicy(config, 'ENABLE')).rejects.toThrow('matching rate-limit');
    expect(request).toHaveBeenCalledTimes(2);
});
test('suspension disables the secret before removing only matching PPPoE sessions', async () => {
    request.mockResolvedValueOnce(reply([owned])).mockResolvedValueOnce(reply({}))
        .mockResolvedValueOnce(reply([{ '.id': '*2', name: 'subscriber', service: 'pppoe' }, { '.id': '*3', name: 'other', service: 'pppoe' }]))
        .mockResolvedValueOnce(reply({}));
    await applyPppoePolicy(config, 'DISABLE');
    expect(request.mock.calls[1][0]).toMatchObject({ method: 'patch', data: { disabled: 'yes' } });
    expect(request.mock.calls[3][0]).toMatchObject({ method: 'delete', url: '/ppp/active/*2' });
});
test('missing local secret cannot authorize disconnecting an unknown active account', async () => {
    request.mockResolvedValueOnce(reply([])).mockResolvedValueOnce(reply([{ name: 'subscriber', service: 'pppoe' }]));
    await expect(applyPppoePolicy(config, 'DISABLE')).rejects.toThrow('without an owned');
});
test('upstream errors never expose request credentials', async () => {
    request.mockRejectedValue(new Error('password=router-secret'));
    await expect(applyPppoePolicy(config, 'ENABLE')).rejects.toThrow('RouterOS request failed');
});

test('RADIUS activation performs preflight without creating a shadow local secret', async () => {
    request.mockResolvedValueOnce(reply([])).mockResolvedValueOnce(reply(profiles));
    await applyPppoePolicy({ ...config, auth_mode: 'RADIUS', radius_enabled: true }, 'ENABLE');
    expect(request).toHaveBeenCalledTimes(3);
    expect(request.mock.calls.every(([args]) => args.method === 'get')).toBe(true);
});
test('RADIUS refuses even an owned local secret that would bypass central authorization', async () => {
    request.mockResolvedValueOnce(reply([owned]));
    await expect(applyPppoePolicy({ ...config, auth_mode: 'RADIUS', radius_enabled: true }, 'ENABLE')).rejects.toThrow('shadow centralized RADIUS');
});
test('RADIUS suspension disconnects its assigned PPPoE account without a local secret', async () => {
    request.mockResolvedValueOnce(reply([])).mockResolvedValueOnce(reply([{ '.id': '*2', name: 'subscriber', service: 'pppoe' }])).mockResolvedValueOnce(reply({}));
    await applyPppoePolicy({ ...config, auth_mode: 'RADIUS', radius_enabled: true }, 'DISABLE');
    expect(request.mock.calls[2][0]).toMatchObject({ method: 'delete', url: '/ppp/active/*2' });
});
test('restricted access verifies the profile marker and reconnects only the target PPP session',async()=>{
 request.mockResolvedValueOnce(reply([owned])).mockResolvedValueOnce(reply([{name:'renewal-only','only-one':'yes','rate-limit':'128k/128k','address-list':'billing-renewal'}])).mockResolvedValueOnce(reply({})).mockResolvedValueOnce(reply([{'.id':'target',name:'subscriber',service:'pppoe'},{'.id':'foreign',name:'other',service:'pppoe'}]));
 await applyPppoePolicy({...config,restricted_profile:'renewal-only',restricted_rate:'128k/128k'},'RESTRICT');
 expect(request.mock.calls.find(([r])=>r.method==='patch')[0].data.profile).toBe('renewal-only');
 expect(request.mock.calls.filter(([r])=>r.method==='delete').map(([r])=>r.url)).toEqual(['/ppp/active/target']);
});
test('a restricted profile without an isolation address list cannot be applied',async()=>{
 request.mockResolvedValueOnce(reply([owned])).mockResolvedValueOnce(reply([{name:'renewal-only','only-one':'yes','rate-limit':'128k/128k'}]));
 await expect(applyPppoePolicy({...config,restricted_profile:'renewal-only',restricted_rate:'128k/128k'},'RESTRICT')).rejects.toThrow('address-list=billing-renewal');
 expect(request.mock.calls.every(([r])=>r.method==='get')).toBe(true);
});
