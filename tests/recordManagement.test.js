'use strict';

jest.mock('../db', () => ({
    query: jest.fn(),
    withTransaction: jest.fn(),
    registryQuery: jest.fn(),
    registryTransaction: jest.fn(),
}));

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const config = require('../config/env');
const { query, withTransaction, registryQuery, registryTransaction } = require('../db');
const routes = require('../routes/adminRoutes');
const { validReason, requireReason, requireConfirmation } = require('../utils/recordManagement');

const subscriberId = '12345678-1234-4234-8234-123456789012';
const serviceId = '12345678-1234-4234-8234-123456789013';
const voucherId = '12345678-1234-4234-8234-123456789014';
const notificationId = '12345678-1234-4234-8234-123456789015';
const deviceId = '12345678-1234-4234-8234-123456789016';
const cpeBindingId = '12345678-1234-4234-8234-123456789018';
const routerId = '12345678-1234-4234-8234-123456789017';
const reason = 'Verified operator correction request';
const auth = () => 'Bearer ' + jwt.sign({ sub: 'operator', role: 'admin' }, config.auth.jwtSecret);

let client;
let registryClient;

function app() {
    const instance = express();
    instance.use(express.json());
    instance.use('/admin', routes);
    return instance;
}

// Each request keeps only its own query calls so assertions stay readable.
function send(method, path, body) {
    client.query.mockClear();
    registryClient.query.mockClear();
    const req = request(app())[method]('/admin' + path).set('Authorization', auth());
    return body === undefined ? req : req.send(body);
}

beforeEach(() => {
    jest.resetAllMocks();
    client = { query: jest.fn() };
    registryClient = { query: jest.fn() };
    withTransaction.mockImplementation(fn => fn(client));
    registryTransaction.mockImplementation(fn => fn(registryClient));
});

// ---------------------------------------------------------------------------
// Shared validation
// ---------------------------------------------------------------------------

test('a destructive reason is 10-1000 characters and confirmation is exact', () => {
    expect(validReason('short')).toBe(false);
    expect(validReason('123456789')).toBe(false);
    expect(validReason('1234567890')).toBe(true);
    expect(validReason('x'.repeat(1001))).toBe(false);
    expect(() => requireReason('too short')).toThrow(/10-1000/);
    expect(requireReason('  ' + reason + '  ')).toBe(reason);
    expect(() => requireConfirmation('Subscriber A', 'Subscriber B')).toThrow(/exactly/);
    expect(requireConfirmation(' Subscriber A ', 'Subscriber A')).toBe('Subscriber A');
});

// ---------------------------------------------------------------------------
// Subscribers
// ---------------------------------------------------------------------------

test('editing subscriber contact details requires a reason and audits the change', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: subscriberId, archived_at: null }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: subscriberId, display_name: 'Jane Wanjiru', phone: '254711111111' }] })
        .mockResolvedValueOnce({});

    const res = await send('patch', `/subscribers/${subscriberId}`, { display_name: 'Jane Wanjiru', phone: '0711111111', reason });

    expect(res.status).toBe(200);
    expect(res.body.subscriber.phone).toBe('254711111111');
    expect(client.query.mock.calls[1][0]).toContain('UPDATE subscribers SET');
    expect(client.query.mock.calls[1][1]).toEqual(['Jane Wanjiru', '254711111111', subscriberId]);
    expect(client.query.mock.calls[2][1][1]).toBe('UPDATE_SUBSCRIBER');
});

test('archived subscribers cannot be edited and edits need a reason', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: subscriberId, archived_at: '2026-01-01' }] });
    expect((await send('patch', `/subscribers/${subscriberId}`, { display_name: 'Jane', reason })).status).toBe(409);

    expect((await send('patch', `/subscribers/${subscriberId}`, { display_name: 'Jane', reason: 'short' })).status).toBe(400);
    expect(client.query).not.toHaveBeenCalled();
});

test('a subscriber with services or history is archived, not deleted', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: subscriberId, external_reference: 'CUST-1', display_name: 'Jane', archived_at: null }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: serviceId, archived_at: '2026-02-01' }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{}] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

    const res = await send('delete', `/subscribers/${subscriberId}`, { confirm: 'CUST-1', reason });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ deleted: false, archived: true });
    expect(client.query.mock.calls[4][0]).toContain('UPDATE subscribers SET archived_at = NOW()');
    expect(client.query.mock.calls[5][1][1]).toBe('ARCHIVE_SUBSCRIBER');
});

test('an unused subscriber with no financial or message history is deleted', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: subscriberId, external_reference: 'CUST-1', display_name: 'Jane', archived_at: null }] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

    const res = await send('delete', `/subscribers/${subscriberId}`, { confirm: 'Jane', reason });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ deleted: true, archived: false });
    expect(client.query.mock.calls[4][0]).toBe('DELETE FROM subscribers WHERE id = $1');
    expect(client.query.mock.calls[5][1][1]).toBe('DELETE_SUBSCRIBER');
});

test('subscriber removal refuses a wrong typed confirmation', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: subscriberId, external_reference: 'CUST-1', display_name: 'Jane', archived_at: null }] });
    expect((await send('delete', `/subscribers/${subscriberId}`, { confirm: 'CUST-999', reason })).status).toBe(400);
});

test('subscriber removal refuses while a service is still active', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: subscriberId, external_reference: 'CUST-1', display_name: 'Jane', archived_at: null }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: serviceId, archived_at: null }] });
    expect((await send('delete', `/subscribers/${subscriberId}`, { confirm: 'CUST-1', reason })).status).toBe(409);
});

test('archived subscribers can be restored with a reason', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: subscriberId, archived_at: '2026-01-01' }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: subscriberId, archived_at: null }] })
        .mockResolvedValueOnce({});

    const res = await send('post', `/subscribers/${subscriberId}/restore`, { reason });

    expect(res.status).toBe(200);
    expect(res.body.subscriber.archived_at).toBeNull();
    expect(client.query.mock.calls[2][1][1]).toBe('RESTORE_SUBSCRIBER');
});

// ---------------------------------------------------------------------------
// Services
// ---------------------------------------------------------------------------

test('a service without history and still in draft is physically deleted', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: serviceId, service_reference: 'SRV-1', billing_account: 'P0000000001', status: 'DRAFT', archived_at: null, applied_mode: 'UNKNOWN', billing_enabled: false }] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ invoices: 0, dunning: 0, notifications: 0, jobs: 0, vouchers: 0, transactions: 0, radius_events: 0, radius_sessions: 0, reservations: 0, fraud: 0, nas_events: 0 }] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

    const res = await send('delete', `/services/${serviceId}`, { confirm: 'P0000000001', reason });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ deleted: true, archived: false });
    expect(client.query.mock.calls[3][0]).toContain('DELETE FROM service_billing_policies');
    expect(client.query.mock.calls[6][1][1]).toBe('DELETE_SERVICE');
});

test('a service with an assigned CPE is archived instead of deleted', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: serviceId, service_reference: 'SRV-1', billing_account: 'P0000000001', status: 'DRAFT', archived_at: null, applied_mode: 'UNKNOWN', billing_enabled: false }] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ invoices: 0, dunning: 0, notifications: 0, jobs: 0, vouchers: 0, transactions: 0, radius_events: 0, radius_sessions: 0, reservations: 0, fraud: 0, nas_events: 0, cpe_devices: 1 }] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

    const res = await send('delete', `/services/${serviceId}`, { confirm: 'SRV-1', reason });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ deleted: false, archived: true });
    expect(client.query.mock.calls[2][0]).toContain('platform.cpe_devices');
    expect(client.query.mock.calls[3][0]).toContain('UPDATE subscriber_services SET archived_at = NOW()');
});

test('a service with invoice history is archived and its billing is disabled', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: serviceId, service_reference: 'SRV-1', billing_account: 'P0000000001', status: 'ACTIVE', archived_at: null, applied_mode: 'PAID', billing_enabled: true }] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ invoices: 3, dunning: 1, notifications: 2, jobs: 4, vouchers: 0, transactions: 0, radius_events: 0, radius_sessions: 0, reservations: 0, fraud: 0, nas_events: 0 }] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

    const res = await send('delete', `/services/${serviceId}`, { confirm: 'SRV-1', reason });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ deleted: false, archived: true });
    expect(client.query.mock.calls[3][0]).toContain('UPDATE subscriber_services SET archived_at = NOW()');
    expect(client.query.mock.calls[4][0]).toContain('UPDATE service_billing_policies SET enabled = FALSE');
    expect(client.query.mock.calls[5][1][1]).toBe('ARCHIVE_SERVICE');
});

test('a restricted service cannot be archived', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: serviceId, service_reference: 'SRV-1', billing_account: 'P0000000001', status: 'ACTIVE', archived_at: null, applied_mode: 'RESTRICTED', billing_enabled: true }] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ invoices: 0, dunning: 0, notifications: 0, jobs: 0, vouchers: 0, transactions: 0, radius_events: 0, radius_sessions: 0, reservations: 0, fraud: 0, nas_events: 0 }] });
    expect((await send('delete', `/services/${serviceId}`, { confirm: 'SRV-1', reason })).status).toBe(409);
});

test('a service with a pending router job cannot be archived', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: serviceId, service_reference: 'SRV-1', billing_account: 'P0000000001', status: 'ACTIVE', archived_at: null, applied_mode: 'PAID', billing_enabled: true }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{}] });
    expect((await send('delete', `/services/${serviceId}`, { confirm: 'SRV-1', reason })).status).toBe(409);
});

test('editing a service reference or plan is audited and requires a reason', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: serviceId, service_reference: 'SRV-1', plan_id: 1, archived_at: null }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: serviceId, service_reference: 'SRV-2', plan_id: 1 }] })
        .mockResolvedValueOnce({});

    const res = await send('patch', `/services/${serviceId}`, { service_reference: 'SRV-2', reason });

    expect(res.status).toBe(200);
    expect(client.query.mock.calls[1][0]).toContain('UPDATE subscriber_services SET service_reference');
    expect(client.query.mock.calls[2][1][1]).toBe('UPDATE_SERVICE');

    expect((await send('patch', `/services/${serviceId}`, { service_reference: 'SRV-3', reason: 'short' })).status).toBe(400);
});

test('archived services can be restored only after their subscriber', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: serviceId, archived_at: '2026-01-01', subscriber_archived: '2026-01-01' }] });
    expect((await send('post', `/services/${serviceId}/restore`, { reason })).status).toBe(409);

    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: serviceId, archived_at: '2026-01-01', subscriber_archived: null }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: serviceId, archived_at: null }] })
        .mockResolvedValueOnce({});
    expect((await send('post', `/services/${serviceId}/restore`, { reason })).status).toBe(200);
});

// ---------------------------------------------------------------------------
// Vouchers and subscriber messages
// ---------------------------------------------------------------------------

test('voucher revocation disables access and queues router cleanup only when provisioned', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: voucherId, username: 'V-1001', is_active: true, router_provisioned: true, revoked_at: null }] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

    const res = await send('post', `/vouchers/${voucherId}/revoke`, { confirm: 'V-1001', reason });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ revoked: true, router_cleanup_queued: true });
    expect(client.query.mock.calls[1][0]).toContain('revoked_at = NOW()');
    expect(client.query.mock.calls[3][0]).toContain('INSERT INTO provisioning_queue');
    expect(client.query.mock.calls[4][1][1]).toBe('REVOKE_VOUCHER');
});

test('only a queued message can be cancelled', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: notificationId, recipient: '254700000001', status: 'QUEUED' }] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});
    const res = await send('post', `/notifications/${notificationId}/cancel`, { confirm: '254700000001', reason });
    expect(res.status).toBe(200);
    expect(client.query.mock.calls[1][0]).toContain("status = 'CANCELLED'");
    expect(client.query.mock.calls[2][1][1]).toBe('CANCEL_SUBSCRIBER_NOTIFICATION');
});

test('a queued message must be cancelled before deletion', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: notificationId, recipient: '254700000001', status: 'QUEUED', kind: 'INVOICE_ISSUED' }] });
    expect((await send('delete', `/notifications/${notificationId}`, { confirm: '254700000001', reason })).status).toBe(409);
    expect(client.query).toHaveBeenCalledTimes(1);
});

test('a terminal message can be deleted with a reason', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: notificationId, recipient: '254700000001', status: 'SENT', kind: 'INVOICE_ISSUED' }] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});
    expect((await send('delete', `/notifications/${notificationId}`, { confirm: '254700000001', reason })).status).toBe(200);
    expect(client.query.mock.calls[1][0]).toBe('DELETE FROM subscriber_notifications WHERE id = $1');
    expect(client.query.mock.calls[2][1][1]).toBe('DELETE_SUBSCRIBER_NOTIFICATION');
});

// ---------------------------------------------------------------------------
// Plans, routers and gateways
// ---------------------------------------------------------------------------

test('plans in use are archived and the archive is audited', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 1, plan_name: 'Home 10M', archived_at: null }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ services: 2, transactions: 0 }] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});
    const res = await send('delete', '/plans/1', { confirm: 'Home 10M', reason });
    expect(res.body).toMatchObject({ deleted: false, archived: true });
    expect(client.query.mock.calls[2][0]).toContain('archived_at = NOW()');
    expect(client.query.mock.calls[3][1][1]).toBe('ARCHIVE_PLAN');
});

test('unused plans are physically deleted', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 1, plan_name: 'Home 10M', archived_at: null }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ services: 0, transactions: 0 }] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});
    const res = await send('delete', '/plans/1', { confirm: 'Home 10M', reason });
    expect(res.body).toMatchObject({ deleted: true, archived: false });
    expect(client.query.mock.calls[2][0]).toBe('DELETE FROM pricing_plans WHERE id = $1');
    expect(client.query.mock.calls[3][1][1]).toBe('DELETE_PLAN');
});

test('archived plans cannot be edited but can be restored', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 1, archived_at: '2026-01-01' }] });
    expect((await send('patch', '/plans/1', { plan_name: 'New', reason })).status).toBe(409);

    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 1, archived_at: '2026-01-01' }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 1, archived_at: null }] })
        .mockResolvedValueOnce({});
    const res = await send('post', '/plans/1/restore', { reason });
    expect(res.status).toBe(200);
    expect(client.query.mock.calls[1][0]).toContain('is_active = TRUE');
});

test('a router linked to services cannot be removed', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: routerId, name: 'nas-1', archived_at: null }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{}] });
    expect((await send('delete', `/routers/${routerId}`, { confirm: 'nas-1', reason })).status).toBe(409);
});

test('the default hotspot router cannot be removed', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: routerId, name: 'nas-1', archived_at: null }] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{}] });
    expect((await send('delete', `/routers/${routerId}`, { confirm: 'nas-1', reason })).status).toBe(409);
});

test('a router with RADIUS history is archived and can be restored', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: routerId, name: 'nas-1', archived_at: null }] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ accounting_events: 4, sessions: 1, reservations: 0, nas_events: 0 }] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});
    expect((await send('delete', `/routers/${routerId}`, { confirm: 'nas-1', reason })).body).toMatchObject({ archived: true });

    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: routerId, archived_at: '2026-01-01' }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: routerId, archived_at: null }] })
        .mockResolvedValueOnce({});
    expect((await send('post', `/routers/${routerId}/restore`, { reason })).status).toBe(200);
});

test('an unused router is physically deleted', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: routerId, name: 'nas-1', archived_at: null }] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ accounting_events: 0, sessions: 0, reservations: 0, nas_events: 0 }] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});
    expect((await send('delete', `/routers/${routerId}`, { confirm: 'nas-1', reason })).body).toMatchObject({ deleted: true });
    expect(client.query.mock.calls[4][0]).toBe('DELETE FROM network_access_servers WHERE id = $1');
});

test('gateway configuration is deleted only after typing its provider name', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'gw-1' }] });
    expect((await send('delete', '/gateways/MPESA_DARAJA', { confirm: 'WRONG', reason })).status).toBe(400);

    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'gw-1' }] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});
    const res = await send('delete', '/gateways/MPESA_DARAJA', { confirm: 'MPESA_DARAJA', reason });
    expect(res.status).toBe(200);
    expect(client.query.mock.calls[1][0]).toBe('DELETE FROM gateways_config WHERE id=$1');
    expect(client.query.mock.calls[2][1][1]).toBe('DELETE_GATEWAY_SETTINGS');
});

// ---------------------------------------------------------------------------
// Billing policy and PPPoE configuration
// ---------------------------------------------------------------------------

test('a billing policy can only be reset when disabled, unrestricted and unheld', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ enabled: true, applied_mode: 'PAID', manual_hold: false, admin_disabled: false, archived_at: null }] });
    expect((await send('delete', `/services/${serviceId}/billing-policy`, { reason })).status).toBe(409);

    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ enabled: true, applied_mode: 'RESTRICTED', manual_hold: false, admin_disabled: false, archived_at: null }] });
    expect((await send('delete', `/services/${serviceId}/billing-policy`, { reason })).status).toBe(409);
});

test('a disabled billing policy can be reset with a reason', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ enabled: false, applied_mode: 'PAID', manual_hold: false, admin_disabled: false, archived_at: null }] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});
    const res = await send('delete', `/services/${serviceId}/billing-policy`, { reason });
    expect(res.status).toBe(200);
    expect(client.query.mock.calls[2][0]).toBe('DELETE FROM service_billing_policies WHERE service_id=$1');
    expect(client.query.mock.calls[3][0]).toContain('RESET_SERVICE_BILLING_POLICY');
});

test('PPPoE settings can be edited while no router job is pending', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ service_id: serviceId, status: 'ACTIVE' }] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ service_id: serviceId, profile_name: 'renewal' }] })
        .mockResolvedValueOnce({});
    const res = await send('patch', `/services/${serviceId}/network`, { profile_name: 'renewal', reason });
    expect(res.status).toBe(200);
    expect(client.query.mock.calls[2][0]).toContain('UPDATE service_network_configs SET profile_name');
    expect(client.query.mock.calls[3][1][1]).toBe('UPDATE_PPPOE_SETTINGS');
});

test('PPPoE edits are refused while a router job is pending', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ service_id: serviceId, status: 'ACTIVE' }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{}] });
    expect((await send('patch', `/services/${serviceId}/network`, { profile_name: 'renewal', reason })).status).toBe(409);
});

test('a PPPoE configuration resets only for an unbilled draft service', async () => {
    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ service_id: serviceId, username: 'P0000000001', status: 'ACTIVE', service_reference: 'SRV-1', billing_enabled: false }] });
    expect((await send('delete', `/services/${serviceId}/network`, { confirm: 'SRV-1', reason })).status).toBe(409);

    client.query
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ service_id: serviceId, username: 'P0000000001', status: 'DRAFT', service_reference: 'SRV-1', billing_enabled: false }] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});
    const res = await send('delete', `/services/${serviceId}/network`, { confirm: 'P0000000001', reason });
    expect(res.status).toBe(200);
    expect(client.query.mock.calls[2][0]).toBe('DELETE FROM service_network_configs WHERE service_id = $1');
    expect(client.query.mock.calls[3][1][1]).toBe('RESET_PPPOE_SETTINGS');
});

// ---------------------------------------------------------------------------
// CPE inventory and ACS binding
// ---------------------------------------------------------------------------

test('a CPE with action history is archived together with its ACS binding', async () => {
    registryClient.query
        .mockResolvedValueOnce({ rows: [{ id: deviceId, label: 'Living room', serial_number: 'SN-1', acs_binding_id: cpeBindingId, acs_device_id: 'ACS-1', archived_at: null, tenant_id: subscriberId, service_id: serviceId }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{}] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});
    const res = await send('delete', `/cpe/${deviceId}`, { confirm: 'Living room', reason });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ archived: true, deleted: false });
    expect(registryClient.query.mock.calls[2][0]).toContain('UPDATE platform.cpe_devices SET archived_at=NOW()');
    expect(registryClient.query.mock.calls[3][0]).toContain('UPDATE platform.acs_devices SET archived_at=NOW()');
});

test('an unused CPE is physically deleted with its ACS binding', async () => {
    registryClient.query
        .mockResolvedValueOnce({ rows: [{ id: deviceId, label: 'Living room', serial_number: 'SN-1', acs_binding_id: cpeBindingId, acs_device_id: 'ACS-1', archived_at: null, tenant_id: subscriberId, service_id: serviceId }] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});
    const res = await send('delete', `/cpe/${deviceId}`, { confirm: 'SN-1', reason });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ archived: false, deleted: true });
    expect(registryClient.query.mock.calls[2][0]).toBe('DELETE FROM platform.acs_devices WHERE cpe_id=$1');
    expect(registryClient.query.mock.calls[3][0]).toBe('DELETE FROM platform.cpe_devices WHERE id=$1');
});

test('CPE removal needs the exact label, serial number or ACS device ID', async () => {
    registryClient.query
        .mockResolvedValueOnce({ rows: [{ id: deviceId, label: 'Living room', serial_number: 'SN-1', acs_binding_id: cpeBindingId, acs_device_id: 'ACS-1', archived_at: null, tenant_id: subscriberId, service_id: serviceId }] });
    expect((await send('delete', `/cpe/${deviceId}`, { confirm: 'Bedroom', reason })).status).toBe(400);
});

// ---------------------------------------------------------------------------
// Archived services are read-only for network operations
// ---------------------------------------------------------------------------

test('an archived service refuses network, PPPoE and RADIUS policy changes', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: serviceId, access_type: 'PPPOE', status: 'ACTIVE', archived_at: '2026-01-01' }] });
    expect((await send('post', `/services/${serviceId}/network-state`, { action: 'SUSPEND', reason })).status).toBe(409);
    expect(client.query).toHaveBeenCalledTimes(1);

    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ service_id: serviceId, status: 'ACTIVE', archived_at: '2026-01-01' }] });
    expect((await send('patch', `/services/${serviceId}/network`, { profile_name: 'renewal', reason })).status).toBe(409);
    expect(client.query).toHaveBeenCalledTimes(1);

    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ service_id: serviceId, username: 'P0000000001', status: 'DRAFT', service_reference: 'SRV-1', archived_at: '2026-01-01', billing_enabled: false }] });
    expect((await send('delete', `/services/${serviceId}/network`, { confirm: 'P0000000001', reason })).status).toBe(409);
    expect(client.query).toHaveBeenCalledTimes(1);

    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ service_id: serviceId, max_sessions: 1, archived_at: '2026-01-01' }] });
    expect((await send('put', `/services/${serviceId}/radius-policy`, { max_sessions: 2, reason })).status).toBe(409);
});

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

test.each([
    ['patch', `/subscribers/${subscriberId}`],
    ['delete', `/subscribers/${subscriberId}`],
    ['post', `/subscribers/${subscriberId}/restore`],
    ['patch', `/services/${serviceId}`],
    ['delete', `/services/${serviceId}`],
    ['post', `/services/${serviceId}/restore`],
    ['delete', `/services/${serviceId}/billing-policy`],
    ['patch', `/services/${serviceId}/network`],
    ['delete', `/services/${serviceId}/network`],
    ['post', `/vouchers/${voucherId}/revoke`],
    ['post', `/notifications/${notificationId}/cancel`],
    ['delete', `/notifications/${notificationId}`],
    ['delete', '/plans/1'],
    ['post', '/plans/1/restore'],
    ['delete', `/routers/${routerId}`],
    ['post', `/routers/${routerId}/restore`],
    ['delete', '/gateways/MPESA_DARAJA'],
    ['delete', `/cpe/${deviceId}`],
])('record management requires authentication for %s %s', async (method, path) => {
    expect((await request(app())[method]('/admin' + path)).status).toBe(401);
    expect(withTransaction).not.toHaveBeenCalled();
    expect(registryTransaction).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(registryQuery).not.toHaveBeenCalled();
});
