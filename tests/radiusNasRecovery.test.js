'use strict';
jest.mock('../db', () => ({ withTransaction: jest.fn(), query: jest.fn() }));
const { withTransaction } = require('../db');
const { recordNasEvent } = require('../services/radiusNasRecovery');
const { admitLogin } = require('../services/radiusAdmission');
const id = '12345678-1234-4234-8234-123456789012';
const body = { nas_ip: '192.0.2.10', status: 'Accounting-On', event_timestamp: String(Math.floor(Date.now() / 1000) - 10) };
let client;
beforeEach(() => { jest.resetAllMocks(); client = { query: jest.fn() }; withTransaction.mockImplementation(fn => fn(client)); });
function setup(boundary = null, duplicate = false) {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id }] }).mockResolvedValueOnce({ rows: [{ id }] })
        .mockResolvedValueOnce({ rows: [{ radius_reset_at: boundary }] }).mockResolvedValueOnce({ rowCount: duplicate ? 1 : 0, rows: [] });
}
test('NAS events lock services before boundary and close only older open sessions', async () => {
    setup(); client.query.mockResolvedValueOnce({ rowCount: 2 }).mockResolvedValueOnce({}).mockResolvedValueOnce({})
        .mockResolvedValueOnce({ rows: [{ id: 'event' }] }).mockResolvedValueOnce({});
    expect(await recordNasEvent(body)).toMatchObject({ outcome: 'APPLIED', sessions_closed: 2 });
    expect(client.query.mock.calls[1][0]).toContain('ORDER BY s.id FOR UPDATE OF s');
    expect(client.query.mock.calls[2][0]).toContain('FOR NO KEY UPDATE');
    expect(client.query.mock.calls[4][0]).toContain('last_event_at < $1');
    expect(client.query.mock.calls[5][0]).toContain('created_at < $1');
    expect(client.query.mock.calls[8][0]).toContain('admin_audit_log');
});
test('duplicate reset is acknowledged without repeating closure', async () => {
    setup(null, true);
    expect(await recordNasEvent(body)).toEqual({ duplicate: true });
    expect(client.query).toHaveBeenCalledTimes(4);
});
test('an older reset is recorded but cannot move the boundary backwards', async () => {
    setup(new Date()); client.query.mockResolvedValueOnce({ rows: [{ id: 'event' }] }).mockResolvedValueOnce({});
    expect(await recordNasEvent(body)).toMatchObject({ outcome: 'IGNORED' });
    expect(client.query.mock.calls.some(([sql]) => sql.includes('UPDATE radius_sessions'))).toBe(false);
});
test.each(['', '0', 'not-a-timestamp', String(Math.floor(Date.now() / 1000) + 60), '1000000000'])('uncertain timestamp %s requires review and never releases capacity', async event_timestamp => {
    setup(); client.query.mockResolvedValueOnce({ rows: [{ id: 'event' }] }).mockResolvedValueOnce({});
    expect(await recordNasEvent({ ...body, event_timestamp })).toMatchObject({ outcome: 'REVIEW', sessions_closed: 0 });
    expect(client.query.mock.calls.some(([sql]) => sql.includes('UPDATE radius_'))).toBe(false);
});
test('an unknown NAS cannot close sessions', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 0 });
    await expect(recordNasEvent(body)).rejects.toMatchObject({ status: 403 });
    expect(client.query).toHaveBeenCalledTimes(1);
});
test('audit failure propagates to roll back the complete reset transaction', async () => {
    setup(); client.query.mockResolvedValueOnce({ rowCount: 2 }).mockResolvedValueOnce({}).mockResolvedValueOnce({})
        .mockResolvedValueOnce({ rows: [{ id: 'event' }] }).mockRejectedValueOnce(new Error('audit unavailable'));
    await expect(recordNasEvent(body)).rejects.toThrow('audit unavailable');
});
test('Accounting-Off blocks new admission even when the service is active', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ service_id: id, nas_id: id, max_sessions: 1 }] })
        .mockResolvedValueOnce({ rows: [{ radius_accounting_state: 'OFF' }] });
    await expect(admitLogin({ username: 'subscriber', nas_ip: '192.0.2.10', admission_token: id })).rejects.toMatchObject({ status: 403 });
    expect(client.query).toHaveBeenCalledTimes(2);
});
