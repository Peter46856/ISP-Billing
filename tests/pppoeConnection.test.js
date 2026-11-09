'use strict';
jest.mock('axios',()=>({get:jest.fn()}));
jest.mock('../db',()=>({query:jest.fn(),registryQuery:jest.fn(),registryTransaction:jest.fn()}));
const axios=require('axios');
const {encryptSecret}=require('../utils/crypto');
const {query,registryQuery,registryTransaction}=require('../db');
const context=require('../utils/tenantContext');
const {identify,validNetwork,saveNetwork}=require('../services/pppoeConnection');
const tenant={id:'12345678-1234-4234-8234-123456789012',schema_name:'isp_'+ 'a'.repeat(32)};
const req={socket:{remoteAddress:'::ffff:10.20.0.7'},ip:'10.99.0.8',headers:{'x-forwarded-for':'10.99.0.8'}};
beforeEach(()=>{jest.resetAllMocks();process.env.TENANCY_ENABLED='true';});
afterEach(()=>{process.env.TENANCY_ENABLED='false';});
test.each(['10.20.0.0/16','172.16.0.0/12','192.168.7.0/24'])('allows private routed network %s',v=>expect(validNetwork(v)).toBe(true));
test.each(['0.0.0.0/0','127.0.0.1/32','8.8.8.0/24','10.20.1.1/16','10.0.0.0/7','172.0.0.0/8'])('rejects unsafe network %s',v=>expect(validNetwork(v)).toBe(false));
function mapped(){axios.get.mockResolvedValue({data:[{address:'10.20.0.7',name:'pppoe-user',service:'pppoe'}]});registryQuery.mockResolvedValue({rowCount:1,rows:[{tenant_id:tenant.id}]});query.mockResolvedValue({rowCount:1,rows:[{id:'session',service_id:'service',host:'router.example',port:443,api_username:'api',nas_password:encryptSecret('router-secret'),username:'pppoe-user'}]});}
test('uses TCP peer and one fresh RADIUS session, ignoring forwarded client identity',async()=>{mapped();const result=await context.runWithTenant(tenant,()=>identify(req));expect(result).toEqual({service_id:'service',session_id:'session',ip:'10.20.0.7'});expect(query.mock.calls[0][1]).toEqual(['10.20.0.7']);expect(query.mock.calls[0][0]).toContain("interval '10 minutes'");});
test('network assigned to another ISP cannot identify its subscriber',async()=>{mapped();registryQuery.mockResolvedValue({rowCount:1,rows:[{tenant_id:'other'}]});expect(await context.runWithTenant(tenant,()=>identify(req))).toBeNull();expect(query).not.toHaveBeenCalled();});
test.each([0,2])('ambiguous or missing sessions (%s) do not issue identity',async count=>{mapped();query.mockResolvedValue({rowCount:count,rows:[]});expect(await context.runWithTenant(tenant,()=>identify(req))).toBeNull();});
test('payment token is invalid after IP or session changes',async()=>{mapped();expect(await context.runWithTenant(tenant,()=>identify(req,{ip:'10.20.0.8',session_id:'session',sub:'service'}))).toBeNull();expect(await context.runWithTenant(tenant,()=>identify(req,{ip:'10.20.0.7',session_id:'previous-session',sub:'service'}))).toBeNull();});
test('owner cannot assign overlapping ISP ranges',async()=>{const client={query:jest.fn().mockResolvedValueOnce({}).mockResolvedValueOnce({rowCount:1}).mockResolvedValueOnce({rowCount:1})};registryTransaction.mockImplementation(fn=>fn(client));await expect(saveNetwork(tenant.id,{network:'10.20.0.0/16',routed_source_confirmed:true,reason:'Configure routed renewal network'},'owner')).rejects.toMatchObject({status:409});expect(client.query.mock.calls.some(([sql])=>sql.startsWith('INSERT'))).toBe(false);});

test('IP reuse or a stale RADIUS record cannot identify a different live router user',async()=>{mapped();axios.get.mockResolvedValue({data:[{address:'10.20.0.7',name:'new-household',service:'pppoe'}]});expect(await context.runWithTenant(tenant,()=>identify(req))).toBeNull();});
test('unreachable router never causes a guessed connection identity',async()=>{mapped();axios.get.mockRejectedValue(new Error('private-router-credentials'));expect(await context.runWithTenant(tenant,()=>identify(req))).toBeNull();});
