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
