'use strict';
jest.mock('../db', () => ({ registryQuery: jest.fn(), registryTransaction: jest.fn(), query: jest.fn() }));
jest.mock('bcrypt', () => ({ compare: jest.fn(), hash: jest.fn() }));
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const db = require('../db');
const config = require('../config/env');
const { runWithTenant, currentTenant, requireTenant } = require('../utils/tenantContext');
const { requireRole, authenticate, createTenant } = require('../services/tenantIdentity');
const { resolveTenant } = require('../middleware/tenantScope');
const id = '12345678-1234-4234-8234-123456789012';
const tenant = { id, schema_name: 'isp_' + 'a'.repeat(32), slug: 'isp-a', status: 'ACTIVE' };
const user = { id, username: 'isp-admin', role: 'ISP_ADMIN', tenant_id: id, is_active: true, token_version: 1, schema_name: tenant.schema_name, status: 'ACTIVE', password_hash: 'hash' };
const token = claims => jwt.sign({ uid:id,sub:'isp-admin',role:'ISP_ADMIN',tid:id,ver:1,...claims }, config.auth.jwtSecret, { issuer:'hotspot-platform',audience:'hotspot-admin' });
beforeEach(() => { jest.resetAllMocks(); process.env.TENANCY_ENABLED = 'true'; });
afterEach(() => { process.env.TENANCY_ENABLED = 'false'; });
function app() { const app = express(); app.get('/private',requireRole('ISP_ADMIN'), (req,res)=>res.json({ tenant:currentTenant().id,role:req.admin.role })); return app; }
test('unscoped access and untrusted schema names fail closed', () => {
    expect(()=>requireTenant()).toThrow('Tenant context');
    expect(()=>runWithTenant({schema_name:'public, platform'},()=>{})).toThrow();
});
test('concurrent async work retains independent immutable tenant contexts', async () => {
    const other = { ...tenant,id:'other',schema_name:'isp_'+'b'.repeat(32) };
    const values = await Promise.all([tenant,other].map(t=>runWithTenant(t,async()=>{await Promise.resolve();expect(Object.isFrozen(currentTenant())).toBe(true);return currentTenant().id;})));
    expect(values).toEqual([id,'other']); expect(currentTenant()).toBeUndefined();
});
test.each([{role:'SUPER_ADMIN'}, {ver:2}, {tid:null}])('wrong role, version or membership cannot use ISP APIs %p', async claims => {
    db.registryQuery.mockResolvedValue({rows:[user]});
    const response = await request(app()).get('/private').set('Authorization','Bearer '+token(claims));
    expect([401,403]).toContain(response.status);
});
test('tenant hints cannot override verified database membership', async () => {
    db.registryQuery.mockResolvedValue({rows:[user]});
    const response = await request(app()).get('/private?isp=other').set('X-ISP-Slug','other').set('Authorization','Bearer '+token({}));
    expect(response.status).toBe(200); expect(response.body.tenant).toBe(id);
});
test.each([{is_active:false},{status:'SUSPENDED'},{role:'SUPER_ADMIN'},{tenant_id:null}])('disabled or changed account is rejected %p', async patch => {
    db.registryQuery.mockResolvedValue({rows:[{...user,...patch}]});
    expect([401,403]).toContain((await request(app()).get('/private').set('Authorization','Bearer '+token({}))).status);
});
test('database outage fails account verification closed', async () => {
    db.registryQuery.mockRejectedValue(new Error('offline'));
    expect((await request(app()).get('/private').set('Authorization','Bearer '+token({}))).status).toBe(503);
});
test('environment-era tokens have no access to database-backed accounts', async () => {
    const old = jwt.sign({sub:'admin',role:'admin'},config.auth.jwtSecret);
    expect((await request(app()).get('/private').set('Authorization','Bearer '+old)).status).toBe(401);
});
test('authentication issues an ISP-bound token only after checking the stored password and role', async () => {
    db.registryQuery.mockResolvedValue({rows:[{...user,tenant_status:'ACTIVE'}]}); bcrypt.compare.mockResolvedValue(true);
    const result = await authenticate('ISP-ADMIN','correct-password','ISP_ADMIN');
    expect(jwt.verify(result,config.auth.jwtSecret)).toMatchObject({uid:id,tid:id,role:'ISP_ADMIN',ver:1});
    expect(bcrypt.compare).toHaveBeenCalledWith('correct-password','hash');
    expect(await authenticate('isp-admin','correct-password','SUPER_ADMIN')).toBeNull();
});
test('public routes require a validated ISP selector', async () => {
    const app = express(); app.get('/public',resolveTenant,(_req,res)=>res.json({tenant:currentTenant().id}));
    expect((await request(app).get('/public')).status).toBe(400);
    db.registryQuery.mockResolvedValue({rowCount:1,rows:[tenant]});
    expect((await request(app).get('/public?isp=isp-a')).body.tenant).toBe(id);
});
test('onboarding rejects weak or malformed account input before migration', async () => {
    await expect(createTenant({name:'ISP',slug:'isp-a',username:'admin',password:'weak'},id)).rejects.toMatchObject({status:400});
    expect(db.registryTransaction).not.toHaveBeenCalled();
});
