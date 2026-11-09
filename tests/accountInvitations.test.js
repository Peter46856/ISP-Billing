'use strict';
jest.mock('../db',()=>({registryTransaction:jest.fn(),migrateTenant:jest.fn()}));
jest.mock('bcrypt',()=>({hash:jest.fn().mockResolvedValue('secure-hash')}));
const {registryTransaction}=require('../db');
const {activateAccount,inviteIsp,replaceInvitation}=require('../services/accountInvitations');
const id='12345678-1234-4234-8234-123456789012';
const body={token:'a'.repeat(64),username:'chosen-admin',password:'My-Chosen-Password-2026!'};
let client;
beforeEach(()=>{jest.clearAllMocks();client={query:jest.fn()};registryTransaction.mockImplementation(fn=>fn(client));});
test.each([{token:'bad'},{username:'INVALID'},{password:'short'},{password:'a'.repeat(73)}])('invalid account enrollment rejected before database %p',async patch=>{
    await expect(activateAccount({...body,...patch})).rejects.toMatchObject({status:400});expect(registryTransaction).not.toHaveBeenCalled();
});
test.each([{used_at:new Date()},{expires_at:new Date(0)}])('used and expired invitations cannot set credentials %p',async patch=>{
    client.query.mockResolvedValueOnce({}).mockResolvedValueOnce({rows:[{id,role:'ISP_ADMIN',tenant_id:id,expires_at:new Date(Date.now()+10000),...patch}]});
    await expect(activateAccount(body)).rejects.toMatchObject({status:410});
    expect(client.query).toHaveBeenCalledTimes(2);
});
test('account role and tenant come only from invitation, never the signup body',async()=>{
    client.query.mockResolvedValueOnce({}).mockResolvedValueOnce({rows:[{id,role:'ISP_ADMIN',tenant_id:id,expires_at:new Date(Date.now()+10000)}]})
        .mockResolvedValueOnce({rowCount:1}).mockResolvedValueOnce({rows:[{id,role:'ISP_ADMIN'}]}).mockResolvedValueOnce({}).mockResolvedValueOnce({});
    expect(await activateAccount({...body,role:'SUPER_ADMIN',tenant_id:'attacker'})).toEqual({activated:true,username:body.username,portal:'/admin/'});
    expect(client.query.mock.calls[3][1]).toEqual([body.username,'secure-hash','ISP_ADMIN',id]);
    expect(JSON.stringify(client.query.mock.calls)).not.toContain(body.password);
    expect(client.query.mock.calls[4][0]).toContain('used_at=NOW()');
});
test('invitation audit failure propagates to transaction rollback',async()=>{
    client.query.mockResolvedValueOnce({rowCount:1}).mockResolvedValueOnce({rows:[{id,expires_at:new Date()}]}).mockRejectedValueOnce(new Error('audit failed'));
    await expect(inviteIsp({tenant_id:id},id)).rejects.toThrow('audit failed');
});

test('replacing an invitation revokes the old one and creates a new private token',async()=>{
    client.query.mockResolvedValueOnce({}).mockResolvedValueOnce({rows:[{id,tenant_id:id,role:'ISP_ADMIN',target_user_id:null}]})
        .mockResolvedValueOnce({}).mockResolvedValueOnce({}).mockResolvedValueOnce({rowCount:1})
        .mockResolvedValueOnce({rows:[{id:'replacement',expires_at:new Date()}]}).mockResolvedValueOnce({});
    const result=await replaceInvitation(id,id);
    expect(client.query.mock.calls[2][0]).toContain('revoked_at=NOW()');
    expect(result.invitation_id).toBe('replacement');expect(result.invitation_token).toMatch(/^[a-f0-9]{64}$/);
    expect(client.query.mock.calls[5][1][0]).not.toBe(result.invitation_token);
});
test('accepted invitations cannot be replaced with a second signup link',async()=>{
    client.query.mockResolvedValueOnce({}).mockResolvedValueOnce({rows:[{id,used_at:new Date()}]});
    await expect(replaceInvitation(id,id)).rejects.toMatchObject({status:409});
    expect(client.query).toHaveBeenCalledTimes(2);
});
test('revoked invitation cannot activate an account',async()=>{
    client.query.mockResolvedValueOnce({}).mockResolvedValueOnce({rows:[{id,revoked_at:new Date(),expires_at:new Date(Date.now()+10000)}]});
    await expect(activateAccount(body)).rejects.toMatchObject({status:410});
});
