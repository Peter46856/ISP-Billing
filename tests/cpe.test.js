'use strict';

jest.mock('../db', () => ({
    query: jest.fn(),
    withTransaction: jest.fn(),
    registryQuery: jest.fn(),
    registryTransaction: jest.fn(),
}));

jest.mock('../services/genieAcs', () => ({
    fetchDevice: jest.fn(),
    sendAction: jest.fn(),
}));

const { registryQuery, registryTransaction } = require('../db');
const acs = require('../services/genieAcs');
const cpe = require('../services/cpe');

const tenantId = '12345678-1234-4234-8234-123456789011';
const serviceId = '12345678-1234-4234-8234-123456789012';
const cpeId = '12345678-1234-4234-8234-123456789013';
const bindingId = '12345678-1234-4234-8234-123456789014';
const actionId = '12345678-1234-4234-8234-123456789015';
const actor = '12345678-1234-4234-8234-123456789016';
const reason = 'Verified operator correction request';
const schema = 'isp_' + 'a'.repeat(32);

let registryClient;

beforeEach(() => {
    jest.resetAllMocks();
    registryClient = { query: jest.fn() };
    registryTransaction.mockImplementation(fn => fn(registryClient));
});

test('CPE inventory lists the assigned device with its active ACS binding', async () => {
    registryQuery.mockResolvedValueOnce({
        rows: [{
            id: cpeId, tenant_id: tenantId, tenant_name: 'Example ISP', service_id: serviceId,
            label: 'Living room', manufacturer: 'MikroTik', model: 'hAP', serial_number: 'SN-1',
            assigned_at: '2026-01-01', archived_at: null, created_at: '2026-01-01',
            acs_binding_id: bindingId, acs_device_id: 'ACS-1', last_inform: '2026-01-02',
        }],
    });

    const rows = await cpe.listCpe(tenantId, false);

    expect(registryQuery.mock.calls[0][0]).toContain('LEFT JOIN platform.acs_devices b ON b.cpe_id=d.id');
    expect(registryQuery.mock.calls[0][0]).toContain('d.tenant_id=$1');
    expect(registryQuery.mock.calls[0][0]).toContain('d.archived_at IS NULL');
    expect(registryQuery.mock.calls[0][1]).toEqual([tenantId]);
    expect(rows).toEqual([expect.objectContaining({
        id: cpeId, acs_binding_id: bindingId, acs_device_id: 'ACS-1', last_inform: '2026-01-02',
    })]);
});

test('CPE inventory can include archived devices and rejects an invalid ISP', async () => {
    registryQuery.mockResolvedValueOnce({ rows: [] });
    await cpe.listCpe(null, true);
    expect(registryQuery.mock.calls[0][0]).not.toContain('d.archived_at IS NULL');
    await expect(cpe.listCpe('not-a-uuid')).rejects.toThrow('Invalid ISP.');
});

test('assigning a CPE creates the inventory row and its ACS binding', async () => {
    acs.fetchDevice.mockResolvedValue({
        acs_device_id: 'ACS-1', manufacturer: 'MikroTik', model: 'hAP', serial_number: 'SN-1', last_inform: '2026-01-01',
    });
    registryClient.query
        .mockResolvedValueOnce({ rows: [{ schema_name: schema }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: serviceId }] })
        .mockResolvedValueOnce({ rows: [{ id: cpeId, tenant_id: tenantId, service_id: serviceId, label: 'Living room', manufacturer: 'MikroTik', model: 'hAP', serial_number: 'SN-1', assigned_at: '2026-01-01', archived_at: null }] })
        .mockResolvedValueOnce({ rows: [{ id: bindingId, acs_device_id: 'ACS-1', last_inform: '2026-01-01' }] })
        .mockResolvedValueOnce({});

    const result = await cpe.assignCpe({
        tenant_id: tenantId, service_id: serviceId, label: ' Living room ', acs_device_id: 'ACS-1', reason,
    }, actor);

    expect(acs.fetchDevice).toHaveBeenCalledWith('ACS-1');
    expect(registryClient.query.mock.calls[1][0]).toContain("access_type='PPPOE'");
    expect(registryClient.query.mock.calls[1][0]).toContain('archived_at IS NULL');
    expect(registryClient.query.mock.calls[2][0]).toContain('INSERT INTO platform.cpe_devices');
    expect(registryClient.query.mock.calls[3][0]).toContain('INSERT INTO platform.acs_devices');
    expect(registryClient.query.mock.calls[3][1][9]).toBe(cpeId);
    expect(registryClient.query.mock.calls[4][0]).toContain("'ASSIGN_CPE'");
    expect(result).toMatchObject({ id: cpeId, acs_binding_id: bindingId, acs_device_id: 'ACS-1' });
});

test('a duplicate active CPE mapping returns a conflict', async () => {
    acs.fetchDevice.mockResolvedValue({ acs_device_id: 'ACS-1', manufacturer: null, model: null, serial_number: null, last_inform: null });
    registryTransaction.mockRejectedValueOnce(Object.assign(new Error('duplicate'), { code: '23505' }));

    await expect(cpe.assignCpe({
        tenant_id: tenantId, service_id: serviceId, label: 'Living room', acs_device_id: 'ACS-1', reason,
    }, actor)).rejects.toMatchObject({ status: 409 });
});

test('requesting a CPE action queues it against the active ACS binding', async () => {
    registryQuery
        .mockResolvedValueOnce({ rows: [{ id: cpeId, tenant_id: tenantId, archived_at: null, acs_binding_id: bindingId, acs_device_id: 'ACS-1' }] })
        .mockResolvedValueOnce({});
    registryClient.query
        .mockResolvedValueOnce({ rows: [{ id: actionId }] })
        .mockResolvedValueOnce({});
    acs.sendAction.mockResolvedValue({ status: 202, task_id: 'task-1' });

    const result = await cpe.requestCpeAction(cpeId, tenantId, 'REBOOT', reason, actor);

    expect(registryClient.query.mock.calls[0][0]).toContain('INSERT INTO platform.acs_actions');
    expect(registryClient.query.mock.calls[0][1]).toEqual([bindingId, tenantId, actor, 'REBOOT', reason]);
    expect(registryClient.query.mock.calls[1][0]).toContain("'REQUEST_CPE_ACTION'");
    expect(acs.sendAction).toHaveBeenCalledWith('ACS-1', 'REBOOT');
    expect(registryQuery.mock.calls[1][1][0]).toBe('QUEUED');
    expect(result).toMatchObject({ action_id: actionId, cpe_id: cpeId, acs_binding_id: bindingId, queued: true });
});

test('a CPE without an active ACS binding cannot receive actions', async () => {
    registryQuery.mockResolvedValueOnce({ rows: [{ id: cpeId, tenant_id: tenantId, archived_at: null, acs_binding_id: null, acs_device_id: null }] });

    await expect(cpe.requestCpeAction(cpeId, tenantId, 'REFRESH', reason, actor)).rejects.toMatchObject({ status: 409 });
    expect(registryTransaction).not.toHaveBeenCalled();
    expect(acs.sendAction).not.toHaveBeenCalled();
});

test('a failed GenieACS action is recorded before the request fails', async () => {
    registryQuery
        .mockResolvedValueOnce({ rows: [{ id: cpeId, tenant_id: tenantId, archived_at: null, acs_binding_id: bindingId, acs_device_id: 'ACS-1' }] })
        .mockResolvedValueOnce({});
    registryClient.query
        .mockResolvedValueOnce({ rows: [{ id: actionId }] })
        .mockResolvedValueOnce({});
    acs.sendAction.mockRejectedValueOnce(new Error('offline'));

    await expect(cpe.requestCpeAction(cpeId, tenantId, 'REFRESH', reason, actor)).rejects.toMatchObject({ status: 503 });
    expect(registryQuery.mock.calls[1][0]).toContain("status='FAILED'");
});

const device = {
    acs_device_id: 'ACS-1', manufacturer: 'MikroTik', model: 'hAP', serial_number: 'SN-1', last_inform: '2026-01-01',
};

test('PPPoE services are listed only from the ISP schema and exclude archived services', async () => {
    registryQuery
        .mockResolvedValueOnce({ rows: [{ schema_name: schema }] })
        .mockResolvedValueOnce({ rows: [{ id: serviceId, service_reference: 'REF-1' }] });

    const rows = await cpe.servicesForTenant(tenantId);

    expect(registryQuery.mock.calls[0]).toEqual(['SELECT schema_name FROM platform.tenants WHERE id=$1', [tenantId]]);
    expect(registryQuery.mock.calls[1][0]).toContain(`FROM "${schema}".subscriber_services`);
    expect(registryQuery.mock.calls[1][0]).toContain("access_type='PPPOE'");
    expect(registryQuery.mock.calls[1][0]).toContain('archived_at IS NULL');
    expect(rows).toEqual([expect.objectContaining({ id: serviceId, service_reference: 'REF-1' })]);
});

test('PPPoE service lookup rejects an invalid or unknown ISP and an unsafe schema', async () => {
    await expect(cpe.servicesForTenant('not-a-uuid')).rejects.toThrow('Invalid ISP.');
    expect(registryQuery).not.toHaveBeenCalled();

    registryQuery.mockResolvedValueOnce({ rows: [] });
    await expect(cpe.servicesForTenant(tenantId)).rejects.toMatchObject({ status: 404, message: 'ISP not found.' });

    registryQuery.mockResolvedValueOnce({ rows: [{ schema_name: 'public; DROP SCHEMA public' }] });
    await expect(cpe.servicesForTenant(tenantId)).rejects.toThrow('Invalid ISP schema.');
    expect(registryQuery).toHaveBeenCalledTimes(2);
});

test.each([
    ['missing ISP', { service_id: serviceId, label: 'Living room', acs_device_id: 'ACS-1', reason }],
    ['invalid ISP', { tenant_id: 'not-a-uuid', service_id: serviceId, label: 'Living room', acs_device_id: 'ACS-1', reason }],
    ['missing service', { tenant_id: tenantId, label: 'Living room', acs_device_id: 'ACS-1', reason }],
    ['blank label', { tenant_id: tenantId, service_id: serviceId, label: '   ', acs_device_id: 'ACS-1', reason }],
    ['over-long label', { tenant_id: tenantId, service_id: serviceId, label: 'a'.repeat(201), acs_device_id: 'ACS-1', reason }],
])('assigning a CPE rejects a body with a %s before contacting GenieACS', async (_name, body) => {
    await expect(cpe.assignCpe(body, actor)).rejects.toMatchObject({ status: 400 });
    expect(acs.fetchDevice).not.toHaveBeenCalled();
    expect(registryTransaction).not.toHaveBeenCalled();
});

test('assigning a CPE requires a valid reason before contacting GenieACS', async () => {
    await expect(cpe.assignCpe({
        tenant_id: tenantId, service_id: serviceId, label: 'Living room', acs_device_id: 'ACS-1', reason: 'short',
    }, actor)).rejects.toMatchObject({ status: 400, message: 'A reason of 10-1000 characters is required.' });
    expect(acs.fetchDevice).not.toHaveBeenCalled();
    expect(registryTransaction).not.toHaveBeenCalled();
});

test('assigning a CPE to an unknown ISP fails without inserting inventory', async () => {
    acs.fetchDevice.mockResolvedValue(device);
    registryClient.query.mockResolvedValueOnce({ rows: [] });

    await expect(cpe.assignCpe({
        tenant_id: tenantId, service_id: serviceId, label: 'Living room', acs_device_id: 'ACS-1', reason,
    }, actor)).rejects.toMatchObject({ status: 404, message: 'ISP not found.' });
    expect(registryClient.query).toHaveBeenCalledTimes(1);
});

test('assigning a CPE to a missing, non-PPPoE, or archived service is rejected', async () => {
    acs.fetchDevice.mockResolvedValue(device);
    registryClient.query
        .mockResolvedValueOnce({ rows: [{ schema_name: schema }] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] });

    await expect(cpe.assignCpe({
        tenant_id: tenantId, service_id: serviceId, label: 'Living room', acs_device_id: 'ACS-1', reason,
    }, actor)).rejects.toMatchObject({ status: 409, message: 'Choose an active PPPoE service belonging to this ISP.' });
    expect(registryClient.query).toHaveBeenCalledTimes(2);
    expect(registryClient.query.mock.calls[1][0]).toContain("access_type='PPPOE'");
    expect(registryClient.query.mock.calls[1][0]).toContain('archived_at IS NULL');
});

test('assigning a CPE rethrows database errors other than a duplicate mapping', async () => {
    acs.fetchDevice.mockResolvedValue(device);
    registryTransaction.mockRejectedValueOnce(Object.assign(new Error('foreign key'), { code: '23503' }));

    await expect(cpe.assignCpe({
        tenant_id: tenantId, service_id: serviceId, label: 'Living room', acs_device_id: 'ACS-1', reason,
    }, actor)).rejects.toMatchObject({ code: '23503' });
});

test('removing a CPE without action history deletes the binding, the inventory row and audits it', async () => {
    registryClient.query
        .mockResolvedValueOnce({
            rows: [{ id: cpeId, tenant_id: tenantId, service_id: serviceId, label: 'Living room', serial_number: 'SN-1', acs_device_id: 'ACS-1', archived_at: null }],
        })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

    const result = await cpe.removeCpe(cpeId, tenantId, reason, 'Living room', actor);

    expect(result).toEqual({ deleted: true, archived: false, id: cpeId });
    expect(registryClient.query.mock.calls[2][0]).toContain('DELETE FROM platform.acs_devices');
    expect(registryClient.query.mock.calls[3][0]).toContain('DELETE FROM platform.cpe_devices');
    expect(registryClient.query.mock.calls[4][0]).toContain("'DELETE_CPE'");
    expect(registryClient.query.mock.calls[4][1][1]).toBe(cpeId);
});

test.each(['SN-1', 'ACS-1'])('removing a CPE accepts %s as the typed confirmation', async confirm => {
    registryClient.query
        .mockResolvedValueOnce({
            rows: [{ id: cpeId, tenant_id: tenantId, service_id: serviceId, label: 'Living room', serial_number: 'SN-1', acs_device_id: 'ACS-1', archived_at: null }],
        })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

    await expect(cpe.removeCpe(cpeId, tenantId, reason, confirm, actor)).resolves.toMatchObject({ deleted: true });
});

test('removing a CPE with action history archives it and its active binding instead of deleting', async () => {
    registryClient.query
        .mockResolvedValueOnce({
            rows: [{ id: cpeId, tenant_id: tenantId, service_id: serviceId, label: 'Living room', serial_number: 'SN-1', acs_device_id: 'ACS-1', archived_at: null }],
        })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ '?column?': 1 }] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

    const result = await cpe.removeCpe(cpeId, tenantId, reason, 'Living room', actor);

    expect(result).toEqual({ deleted: false, archived: true, id: cpeId });
    expect(registryClient.query.mock.calls[2][0]).toContain('UPDATE platform.cpe_devices SET archived_at=NOW()');
    expect(registryClient.query.mock.calls[3][0]).toContain('UPDATE platform.acs_devices SET archived_at=NOW()');
    expect(registryClient.query.mock.calls[3][0]).toContain('cpe_id=$1');
    expect(registryClient.query.mock.calls[4][0]).toContain("'ARCHIVE_CPE'");
    expect(registryClient.query.mock.calls[2][0]).not.toContain('DELETE FROM');
});

test('removing a CPE rejects a wrong typed confirmation', async () => {
    registryClient.query.mockResolvedValueOnce({
        rows: [{ id: cpeId, tenant_id: tenantId, service_id: serviceId, label: 'Living room', serial_number: 'SN-1', acs_device_id: 'ACS-1', archived_at: null }],
    });

    await expect(cpe.removeCpe(cpeId, tenantId, reason, 'Living-room', actor))
        .rejects.toMatchObject({ status: 400, message: 'Type the CPE label, serial number, or ACS device ID exactly to confirm.' });
    expect(registryClient.query).toHaveBeenCalledTimes(1);
});

test('removing an archived CPE is rejected before confirmation or history checks', async () => {
    registryClient.query.mockResolvedValueOnce({
        rows: [{ id: cpeId, tenant_id: tenantId, service_id: serviceId, label: 'Living room', serial_number: 'SN-1', acs_device_id: 'ACS-1', archived_at: '2026-01-03' }],
    });

    await expect(cpe.removeCpe(cpeId, tenantId, reason, 'Living room', actor))
        .rejects.toMatchObject({ status: 409, message: 'This CPE is already archived.' });
    expect(registryClient.query).toHaveBeenCalledTimes(1);
});

test('removing an invalid or unavailable CPE returns 400 or 404', async () => {
    await expect(cpe.removeCpe('not-a-uuid', tenantId, reason, 'x', actor)).rejects.toMatchObject({ status: 400 });
    expect(registryTransaction).not.toHaveBeenCalled();

    registryClient.query.mockResolvedValueOnce({ rows: [] });
    await expect(cpe.removeCpe(cpeId, tenantId, reason, 'x', actor)).rejects.toMatchObject({ status: 404 });
});

test('removing a CPE requires a valid reason', async () => {
    await expect(cpe.removeCpe(cpeId, tenantId, 'short', 'Living room', actor))
        .rejects.toMatchObject({ status: 400, message: 'A reason of 10-1000 characters is required.' });
    expect(registryTransaction).not.toHaveBeenCalled();
});

test('CPE removal is tenant-scoped for an ISP and unscoped for the platform owner', async () => {
    const row = {
        id: cpeId, tenant_id: tenantId, service_id: serviceId, label: 'Living room', serial_number: 'SN-1', acs_device_id: 'ACS-1', archived_at: null,
    };
    registryClient.query
        .mockResolvedValueOnce({ rows: [row] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

    await cpe.removeCpe(cpeId, tenantId, reason, 'Living room', actor);

    expect(registryClient.query.mock.calls[0][0]).toContain('AND d.tenant_id=$2');
    expect(registryClient.query.mock.calls[0][1]).toEqual([cpeId, tenantId]);

    registryClient.query
        .mockResolvedValueOnce({ rows: [row] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

    await cpe.removeCpe(cpeId, null, reason, 'Living room', actor);

    expect(registryClient.query.mock.calls[5][0]).not.toContain('tenant_id=$2');
    expect(registryClient.query.mock.calls[5][1]).toEqual([cpeId]);
});

test('a completed GenieACS action is marked COMPLETED and not queued', async () => {
    registryQuery
        .mockResolvedValueOnce({ rows: [{ id: cpeId, tenant_id: tenantId, archived_at: null, acs_binding_id: bindingId, acs_device_id: 'ACS-1' }] })
        .mockResolvedValueOnce({});
    registryClient.query
        .mockResolvedValueOnce({ rows: [{ id: actionId }] })
        .mockResolvedValueOnce({});
    acs.sendAction.mockResolvedValue({ status: 200, task_id: 'task-1' });

    const result = await cpe.requestCpeAction(cpeId, tenantId, 'REFRESH', reason, actor);

    expect(registryQuery.mock.calls[1][1][0]).toBe('COMPLETED');
    expect(result).toMatchObject({ action_id: actionId, cpe_id: cpeId, acs_binding_id: bindingId, queued: false });
});

test('a platform-wide CPE action does not filter by ISP', async () => {
    registryQuery
        .mockResolvedValueOnce({ rows: [{ id: cpeId, tenant_id: tenantId, archived_at: null, acs_binding_id: bindingId, acs_device_id: 'ACS-1' }] })
        .mockResolvedValueOnce({});
    registryClient.query
        .mockResolvedValueOnce({ rows: [{ id: actionId }] })
        .mockResolvedValueOnce({});
    acs.sendAction.mockResolvedValue({ status: 202, task_id: 'task-2' });

    await cpe.requestCpeAction(cpeId, null, 'REBOOT', reason, actor);

    expect(registryQuery.mock.calls[0][0]).not.toContain('tenant_id=$2');
    expect(registryQuery.mock.calls[0][1]).toEqual([cpeId]);
});

test('requesting a CPE action rejects an invalid id, action, or reason before any query', async () => {
    await expect(cpe.requestCpeAction('not-a-uuid', tenantId, 'REFRESH', reason, actor)).rejects.toMatchObject({ status: 400 });
    await expect(cpe.requestCpeAction(cpeId, tenantId, 'FACTORY_RESET', reason, actor)).rejects.toMatchObject({ status: 400 });
    await expect(cpe.requestCpeAction(cpeId, tenantId, 'REFRESH', 'short', actor)).rejects.toMatchObject({ status: 400 });
    expect(registryQuery).not.toHaveBeenCalled();
    expect(registryTransaction).not.toHaveBeenCalled();
});

test('an archived CPE cannot receive actions', async () => {
    registryQuery.mockResolvedValueOnce({
        rows: [{ id: cpeId, tenant_id: tenantId, archived_at: '2026-01-03', acs_binding_id: bindingId, acs_device_id: 'ACS-1' }],
    });

    await expect(cpe.requestCpeAction(cpeId, tenantId, 'REFRESH', reason, actor))
        .rejects.toMatchObject({ status: 409, message: 'This CPE is archived and cannot receive actions.' });
    expect(registryTransaction).not.toHaveBeenCalled();
    expect(acs.sendAction).not.toHaveBeenCalled();
});
