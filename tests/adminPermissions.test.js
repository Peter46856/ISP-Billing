'use strict';

const fs = require('fs');
const path = require('path');
const {
    ALL_PERMISSIONS,
    UNMAPPED,
    isKnownPermission,
    validatePermissions,
    permissionFor,
} = require('../services/adminPermissions');

test('the capability catalogue exposes the expected read/write pairs', () => {
    expect(ALL_PERMISSIONS).toHaveLength(16);
    expect(ALL_PERMISSIONS).toContain('subscribers.read');
    expect(ALL_PERMISSIONS).toContain('subscribers.write');
    expect(ALL_PERMISSIONS).toContain('reports.read');
    expect(ALL_PERMISSIONS).toContain('reports.export');
    expect(ALL_PERMISSIONS).not.toContain('reports.write');
    expect(isKnownPermission('cpe.write')).toBe(true);
    expect(isKnownPermission('reports.write')).toBe(false);
    expect(isKnownPermission('delete_everything')).toBe(false);
});

test('validatePermissions rejects unknown values and normalises the rest', () => {
    expect(validatePermissions(['billing.read', 'subscribers.read', 'billing.read']))
        .toEqual(['billing.read', 'subscribers.read']);
    for (const invalid of [['billing.read', 'drop_tables'], 'billing.read']) {
        try {
            validatePermissions(invalid);
            throw new Error('validatePermissions should have rejected the input');
        } catch (err) {
            expect(err).toMatchObject({ status: 400 });
        }
    }
    expect(() => validatePermissions([])).not.toThrow();
});

test('permissionFor classifies read and write routes by area', () => {
    expect(permissionFor('GET', '/me')).toBeNull();
    expect(permissionFor('POST', '/password')).toBeNull();
    expect(permissionFor('GET', '/staff')).toBeNull();
    expect(permissionFor('GET', '/reports/summary')).toBe('reports.read');
    expect(permissionFor('GET', '/reports/export')).toBe('reports.export');
    expect(permissionFor('GET', '/subscribers')).toBe('subscribers.read');
    expect(permissionFor('DELETE', '/subscribers/123')).toBe('subscribers.write');
    expect(permissionFor('GET', '/subscribers/123/invoices')).toBe('billing.read');
    expect(permissionFor('POST', '/subscribers/123/receipts')).toBe('billing.write');
    expect(permissionFor('GET', '/transactions')).toBe('payments.read');
    expect(permissionFor('POST', '/transactions/123/mpesa-query')).toBe('payments.write');
    expect(permissionFor('GET', '/routers')).toBe('network.read');
    expect(permissionFor('POST', '/services/123/network')).toBe('network.write');
    expect(permissionFor('GET', '/cpe')).toBe('cpe.read');
    expect(permissionFor('DELETE', '/acs/devices/123')).toBe('cpe.write');
    expect(permissionFor('PUT', '/gateways/mpesa')).toBe('settings.write');
    expect(permissionFor('GET', '/services/123/billing-policy')).toBe('settings.read');
});

test('permissionFor fails closed for any route that has not been classified', () => {
    expect(permissionFor('GET', '/brand-new-route')).toBe(UNMAPPED);
    expect(ALL_PERMISSIONS).not.toContain(UNMAPPED);
});

test('every registered admin route is classified in the catalogue', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../routes/adminRoutes.js'), 'utf8');
    const routes = [...source.matchAll(/router\.(get|post|patch|put|delete)\('([^']+)'/g)];
    expect(routes.length).toBeGreaterThan(40);
    const unclassified = routes
        .map(match => ({ method: match[1].toUpperCase(), route: match[2] }))
        .filter(({ method, route }) => {
            const concrete = route.replace(/:([a-zA-Z_]+)/g, '11111111-1111-4111-8111-111111111111');
            return permissionFor(method, concrete) === UNMAPPED;
        });
    expect(unclassified).toEqual([]);
});
