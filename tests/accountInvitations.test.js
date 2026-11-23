'use strict';
jest.mock('../db',()=>({registryTransaction:jest.fn(),migrateTenant:jest.fn()}));
jest.mock('bcrypt',()=>({hash:jest.fn().mockResolvedValue('secure-hash')}));
const {registryTransaction}=require('../db');
const {activateAccount,inviteIsp,replaceInvitation,inviteStaff,inviteStaffReset}=require('../services/accountInvitations');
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

test('staff invitations require a tenant and at least one valid capability',async()=>{
    await expect(inviteStaff({permissions:['billing.read']},id)).rejects.toMatchObject({status:400});
    await expect(inviteStaff({tenant_id:id,permissions:['delete_everything']},id)).rejects.toMatchObject({status:400});
    expect(registryTransaction).not.toHaveBeenCalled();
});

test('staff invitations create a staff account with only the granted permissions',async()=>{
    client.query.mockResolvedValueOnce({rows:[{id}]})
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({rows:[{id:'invitation-id',expires_at:new Date()}]})
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});
    const result=await inviteStaff({tenant_id:id,permissions:['cpe.read','billing.read','billing.read']},id);
    expect(result.user_id).toMatch(/^[a-f0-9-]{36}$/);
    expect(result.invitation_token).toMatch(/^[a-f0-9]{64}$/);
    expect(client.query.mock.calls[1][0]).toContain("'ISP_STAFF'");
    expect(client.query.mock.calls[2][1]).toEqual([result.user_id,'billing.read']);
    expect(client.query.mock.calls[3][1]).toEqual([result.user_id,'cpe.read']);
    expect(client.query.mock.calls[1][1][2]).toMatch(/^staff_[a-f0-9]{32}$/);
    expect(client.query.mock.calls[1][1][3]).not.toBe(body.password);
    const audit=client.query.mock.calls.at(-1);
    expect(audit[0]).toContain("'INVITE_ISP_STAFF'");
    expect(JSON.parse(audit[1][2])).toMatchObject({tenant_id:id,permissions:['billing.read','cpe.read']});
});

test('a staff invitation is refused when the tenant is unavailable',async()=>{
    client.query.mockResolvedValueOnce({rows:[]});
    await expect(inviteStaff({tenant_id:id,permissions:['billing.read']},id)).rejects.toMatchObject({status:409});
});

test('staff recovery revokes old links and issues a one-time staff link',async()=>{
    client.query.mockResolvedValueOnce({})
        .mockResolvedValueOnce({rows:[{id}]})
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({rows:[{id:'new-invitation',expires_at:new Date()}]})
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});
    const result=await inviteStaffReset(id,id,id);
    expect(client.query.mock.calls[1][0]).toContain("role='ISP_STAFF'");
    expect(client.query.mock.calls[2][0]).toContain('used_at=NOW()');
    expect(result.invitation_id).toBe('new-invitation');
    expect(client.query.mock.calls.at(-1)[0]).toContain("'RESET_ISP_STAFF_PASSWORD'");
});

test('recovery cannot be issued for an administrator account',async()=>{
    client.query.mockResolvedValueOnce({}).mockResolvedValueOnce({rows:[]});
    await expect(inviteStaffReset(id,id,id)).rejects.toMatchObject({status:404});
});
