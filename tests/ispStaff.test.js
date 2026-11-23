'use strict';

jest.mock('../db', () => ({ registryQuery: jest.fn(), registryTransaction: jest.fn(), query: jest.fn() }));

const { registryQuery, registryTransaction } = require('../db');
const ispStaff = require('../services/ispStaff');

const tenantId = '12345678-1234-4234-8234-123456789012';
const staffId = '12345678-1234-4234-8234-123456789013';
const actorId = '12345678-1234-4234-8234-123456789014';
const username = 'support.user';
const reason = 'Reviewed and reduced access after staff role change';
let client;

beforeEach(() => {
    jest.resetAllMocks();
    client = { query: jest.fn() };
    registryTransaction.mockImplementation(fn => fn(client));
});

// Mocked clients accept malformed SQL, so assert that every placeholder is
// actually bound by the argument list (e.g. a stray $2 with a single argument).
function assertPlaceholdersBound() {
    for (const [sql, params] of client.query.mock.calls) {
        const indexes = [...String(sql).matchAll(/\$(\d+)/g)].map(match => Number(match[1]));
        if (indexes.length) expect(Math.max(...indexes)).toBe(params.length);
    }
}

test('list returns staff for the tenant with a sorted permission array', async () => {
    const rows = [{ id: staffId, username, is_active: true, permissions: ['billing.read', 'cpe.read'] }];
    registryQuery.mockResolvedValue({ rows });
    expect(await ispStaff.list(tenantId)).toEqual(rows);
    expect(registryQuery.mock.calls[0][1]).toEqual([tenantId]);
    expect(registryQuery.mock.calls[0][0]).toContain("role = 'ISP_STAFF'");
    expect(registryQuery.mock.calls[0][0]).toContain('array_agg');
    await expect(ispStaff.list('not-a-uuid')).rejects.toMatchObject({ status: 404 });
});

test('update requires a reason of 10-1000 characters', async () => {
    await expect(ispStaff.update(tenantId, staffId, { permissions: ['billing.read'], reason: 'short', confirm: username }, actorId))
        .rejects.toMatchObject({ status: 400 });
    await expect(ispStaff.update(tenantId, staffId, { permissions: ['billing.read'], reason: 'x'.repeat(1001), confirm: username }, actorId))
        .rejects.toMatchObject({ status: 400 });
    expect(registryTransaction).not.toHaveBeenCalled();
});

test('update requires either permissions or an active state', async () => {
    await expect(ispStaff.update(tenantId, staffId, { reason, confirm: username }, actorId))
        .rejects.toMatchObject({ status: 400 });
    expect(registryTransaction).not.toHaveBeenCalled();
});

test('update replaces permissions, bumps token_version and writes an audit record', async () => {
    client.query
        .mockResolvedValueOnce({ rows: [{ id: staffId, username }] }) // staff lookup
        .mockResolvedValueOnce({})                                   // delete old permissions
        .mockResolvedValueOnce({})                                   // insert billing.read
        .mockResolvedValueOnce({})                                   // insert cpe.read
        .mockResolvedValueOnce({})                                   // token_version bump
        .mockResolvedValueOnce({});                                  // audit log

    expect(await ispStaff.update(tenantId, staffId, {
        permissions: ['cpe.read', 'billing.read'], reason, confirm: username,
    }, actorId)).toEqual({ id: staffId, updated: true });

    expect(client.query.mock.calls[0][1]).toEqual([staffId, tenantId]);
    expect(client.query.mock.calls[1][0]).toContain('DELETE FROM platform.user_permissions');
    expect(client.query.mock.calls[2][1]).toEqual([staffId, 'billing.read']);
    expect(client.query.mock.calls[3][1]).toEqual([staffId, 'cpe.read']);
    expect(client.query.mock.calls[4][0]).toContain('token_version=token_version+1');
    const audit = client.query.mock.calls[5];
    expect(audit[0]).toContain("'UPDATE_ISP_STAFF'");
    expect(audit[1][0]).toBe(actorId);
    expect(JSON.parse(audit[1][2])).toMatchObject({ reason, permissions: ['billing.read', 'cpe.read'] });
    assertPlaceholdersBound();
});

test('update disables an account without altering its permissions', async () => {
    client.query
        .mockResolvedValueOnce({ rows: [{ id: staffId, username }] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

    await ispStaff.update(tenantId, staffId, { is_active: false, reason, confirm: username }, actorId);

    expect(client.query.mock.calls[1][0]).toContain('SET is_active=$1');
    expect(client.query.mock.calls[1][1]).toEqual([false, staffId]);
    expect(client.query.mock.calls[2][0]).toContain("'UPDATE_ISP_STAFF'");
    expect(JSON.parse(client.query.mock.calls[2][1][2])).toMatchObject({ reason, is_active: false });
    assertPlaceholdersBound();
});

test('update refuses a missing or incorrect typed confirmation', async () => {
    client.query.mockResolvedValueOnce({ rows: [{ id: staffId, username }] });
    await expect(ispStaff.update(tenantId, staffId, { is_active: false, reason, confirm: 'wrong' }, actorId))
        .rejects.toThrow('Type the staff username exactly to confirm.');
    expect(client.query).toHaveBeenCalledTimes(1);
});

test('update rejects unknown permissions before opening a transaction', async () => {
    await expect(ispStaff.update(tenantId, staffId, {
        permissions: ['delete_everything'], reason, confirm: username,
    }, actorId)).rejects.toMatchObject({ status: 400 });
    expect(registryTransaction).not.toHaveBeenCalled();
});

test('an account from another tenant cannot be changed', async () => {
    client.query.mockResolvedValueOnce({ rows: [] });
    await expect(ispStaff.update(tenantId, staffId, { is_active: false, reason, confirm: username }, actorId))
        .rejects.toMatchObject({ status: 404 });
});
