'use strict';

jest.mock('../db', () => ({ registryQuery: jest.fn(), registryTransaction: jest.fn(), query: jest.fn() }));
jest.mock('bcrypt', () => ({ compare: jest.fn(), hash: jest.fn() }));
jest.mock('../services/platformBilling', () => ({ accessForTenant: jest.fn() }));

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const db = require('../db');
const billing = require('../services/platformBilling');
const config = require('../config/env');
const { currentTenant } = require('../utils/tenantContext');
const { requirePermission, requireIspAdmin, isFullAdmin } = require('../middleware/permissions');
const { authenticateIsp, requireIspAuth } = require('../services/tenantIdentity');
const { UNMAPPED } = require('../services/adminPermissions');

const id = '12345678-1234-4234-8234-123456789012';
const tenant = { id, schema_name: 'isp_' + 'a'.repeat(32), slug: 'isp-a', name: 'ISP A', status: 'ACTIVE' };
const staff = {
    id, username: 'support.user', role: 'ISP_STAFF', tenant_id: id,
    is_active: true, token_version: 1, slug: tenant.slug, name: tenant.name,
    schema_name: tenant.schema_name, status: 'ACTIVE', legacy_config: false,
};
const staffToken = claims => jwt.sign(
    { uid: id, sub: 'support.user', role: 'ISP_STAFF', tid: id, ver: 1, ...claims },
    config.auth.jwtSecret,
    { issuer: 'hotspot-platform', audience: 'hotspot-admin' },
);

function permissionApp(permission, role = 'ISP_STAFF', permissions = []) {
    const app = express();
    app.get('/test', (req, res, next) => {
        req.admin = { sub: 'tester', role, permissions };
        next();
    }, requirePermission(permission), (_req, res) => res.json({ ok: true }));
    return app;
}

beforeEach(() => {
    jest.resetAllMocks();
    billing.accessForTenant.mockResolvedValue({ state: 'ACTIVE' });
});

describe('requirePermission middleware', () => {
    test('full administrators bypass capability checks', async () => {
        expect(isFullAdmin({ admin: { role: 'admin' } })).toBe(true);
        expect(isFullAdmin({ admin: { role: 'ISP_ADMIN' } })).toBe(true);
        expect(isFullAdmin({ admin: { role: 'SUPER_ADMIN' } })).toBe(true);
        expect(isFullAdmin({ admin: { role: 'ISP_STAFF' } })).toBe(false);
        expect((await request(permissionApp('billing.write', 'ISP_ADMIN')).get('/test')).status).toBe(200);
        expect((await request(permissionApp(UNMAPPED, 'admin')).get('/test')).status).toBe(200);
    });

    test('a null capability allows every authenticated account', async () => {
        expect((await request(permissionApp(null)).get('/test')).status).toBe(200);
        expect((await request(permissionApp(null, 'ISP_STAFF', [])).get('/test')).status).toBe(200);
    });

    test('staff are allowed only capabilities granted to their account', async () => {
        expect((await request(permissionApp('billing.read', 'ISP_STAFF', ['billing.read'])).get('/test')).status).toBe(200);
        const denied = await request(permissionApp('billing.write', 'ISP_STAFF', ['billing.read'])).get('/test');
        expect(denied.status).toBe(403);
        expect(denied.body.error).toMatch(/does not have permission/);
    });

    test('unmapped and missing capabilities fail closed', async () => {
        expect((await request(permissionApp(UNMAPPED)).get('/test')).status).toBe(403);
        expect((await request(permissionApp('cpe.read', 'ISP_STAFF', undefined)).get('/test')).status).toBe(403);
    });

    test('only the ISP administrator can manage staff accounts', async () => {
        const app = express();
        app.get('/staff', (req, res, next) => { req.admin = { role: req.get('x-role') }; next(); }, requireIspAdmin, (_req, res) => res.json({ ok: true }));
        expect((await request(app).get('/staff').set('x-role', 'ISP_ADMIN')).status).toBe(200);
        expect((await request(app).get('/staff').set('x-role', 'ISP_STAFF')).status).toBe(403);
        expect((await request(app).get('/staff').set('x-role', 'SUPER_ADMIN')).status).toBe(403);
    });
});

describe('ISP staff authentication', () => {
    test('authenticateIsp accepts active staff with the stored password', async () => {
        db.registryQuery.mockResolvedValue({ rows: [{ ...staff, tenant_status: 'ACTIVE', password_hash: 'hash' }] });
        bcrypt.compare.mockResolvedValue(true);
        const token = await authenticateIsp('SUPPORT.USER', 'correct-password');
        expect(jwt.verify(token, config.auth.jwtSecret)).toMatchObject({
            uid: id, tid: id, role: 'ISP_STAFF', ver: 1,
        });
        expect(db.registryQuery.mock.calls[0][1]).toEqual(['support.user']);
    });

    test('ISP administrators share the admin portal login', async () => {
        db.registryQuery.mockResolvedValue({ rows: [{ ...staff, role: 'ISP_ADMIN', tenant_status: 'ACTIVE', password_hash: 'hash' }] });
        bcrypt.compare.mockResolvedValue(true);
        const token = await authenticateIsp('support.user', 'correct-password');
        expect(jwt.verify(token, config.auth.jwtSecret)).toMatchObject({ role: 'ISP_ADMIN' });
    });

    test.each([
        { role: 'SUPER_ADMIN' },
        { is_active: false },
        { tenant_id: null },
        { tenant_status: 'SUSPENDED' },
    ])('authenticateIsp rejects accounts that cannot use the admin portal (%p)', async patch => {
        db.registryQuery.mockResolvedValue({ rows: [{ ...staff, tenant_status: 'ACTIVE', password_hash: 'hash', ...patch }] });
        bcrypt.compare.mockResolvedValue(true);
        expect(await authenticateIsp('support.user', 'correct-password')).toBeNull();
    });

    test('a wrong password never issues a token', async () => {
        db.registryQuery.mockResolvedValue({ rows: [{ ...staff, tenant_status: 'ACTIVE', password_hash: 'hash' }] });
        bcrypt.compare.mockResolvedValue(false);
        expect(await authenticateIsp('support.user', 'wrong-password')).toBeNull();
    });
});

describe('requireIspAuth middleware', () => {
    function app() {
        const instance = express();
        instance.get('/protected', requireIspAuth(), (_req, res) => res.json({
            role: _req.admin.role,
            permissions: _req.admin.permissions,
            sub: _req.admin.sub,
            tenant: currentTenant()?.id || null,
        }));
        return instance;
    }

    test('loads staff permissions on every request within the tenant context', async () => {
        db.registryQuery
            .mockResolvedValueOnce({ rows: [staff] })
            .mockResolvedValueOnce({ rows: [{ permission: 'billing.read' }, { permission: 'cpe.read' }] });
        const response = await request(app()).get('/protected').set('Authorization', 'Bearer ' + staffToken());
        expect(response.status).toBe(200);
        expect(response.body).toEqual({
            role: 'ISP_STAFF',
            permissions: ['billing.read', 'cpe.read'],
            sub: 'support.user',
            tenant: id,
        });
        expect(db.registryQuery.mock.calls[1][0]).toContain('platform.user_permissions');
        expect(billing.accessForTenant).toHaveBeenCalledWith(id);
    });

    test('permission changes take effect on the next request without a new token', async () => {
        db.registryQuery
            .mockResolvedValueOnce({ rows: [staff] })
            .mockResolvedValueOnce({ rows: [] });
        const response = await request(app()).get('/protected').set('Authorization', 'Bearer ' + staffToken());
        expect(response.status).toBe(200);
        expect(response.body.permissions).toEqual([]);
    });

    test('a stale token_version cannot continue the session', async () => {
        db.registryQuery.mockResolvedValue({ rows: [{ ...staff, token_version: 2 }] });
        const response = await request(app()).get('/protected').set('Authorization', 'Bearer ' + staffToken());
        expect(response.status).toBe(401);
        expect(db.registryQuery).toHaveBeenCalledTimes(1);
        expect(billing.accessForTenant).not.toHaveBeenCalled();
    });

    test('a staff account for a suspended ISP is refused', async () => {
        db.registryQuery.mockResolvedValue({ rows: [{ ...staff, status: 'SUSPENDED' }] });
        expect((await request(app()).get('/protected').set('Authorization', 'Bearer ' + staffToken())).status).toBe(403);
    });
});
