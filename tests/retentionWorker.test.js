'use strict';

jest.mock('../config/env', () => ({
    retention: {
        intervalMs: 3600000,
        batchSize: 1000,
        paymentEventDays: 30,
        statusCheckDays: 30,
        serviceNetworkJobDays: 14,
        notificationDays: 90,
        acsActionDays: 90,
        auditLogDays: 0,
    },
}));
jest.mock('../db', () => ({
    withTransaction: jest.fn(),
    registryTransaction: jest.fn(),
}));
jest.mock('../services/tenantWorkers', () => ({ forEachTenant: jest.fn() }));
jest.mock('../utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const config = require('../config/env');
const { withTransaction, registryTransaction } = require('../db');
const { forEachTenant } = require('../services/tenantWorkers');
const logger = require('../utils/logger');
const {
    deleteTerminal,
    deleteByAge,
    runTenantRetention,
    runPlatformRetention,
    runRetentionPass,
    startRetentionWorker,
} = require('../workers/retentionWorker');

function makeClient({ rows = 1, tableExists = true } = {}) {
    const queries = [];
    return {
        queries,
        async query(sql, params = []) {
            const text = String(sql).replace(/\s+/g, ' ').trim();
            queries.push({ text, params });
            if (text.startsWith('SELECT to_regclass')) {
                return { rows: [{ name: tableExists ? 'relation' : null }], rowCount: 1 };
            }
            if (text.startsWith('DELETE')) {
                const table = /\bFROM ([\w.]+)/.exec(text)[1];
                return { rows: [], rowCount: typeof rows === 'function' ? rows(table) : rows };
            }
            return { rows: [], rowCount: 0 };
        },
    };
}

function deleteQueries(client) {
    return client.queries.filter((query) => query.text.startsWith('DELETE'));
}

beforeEach(() => {
    jest.clearAllMocks();
    config.retention.auditLogDays = 0;
    config.retention.batchSize = 1000;
});

describe('deleteTerminal', () => {
    test('is a no-op when the window is disabled', async () => {
        const client = makeClient();
        expect(await deleteTerminal(client, {
            table: 'payment_events', statuses: ['PROCESSED'], days: 0, batchSize: 10,
        })).toBe(0);
        expect(await deleteTerminal(client, {
            table: 'payment_events', statuses: ['PROCESSED'], days: -5, batchSize: 10,
        })).toBe(0);
        expect(client.queries).toHaveLength(0);
    });

    test('deletes only terminal statuses older than the window', async () => {
        const client = makeClient({ rows: 7 });
        const deleted = await deleteTerminal(client, {
            table: 'payment_events',
            statuses: ['PROCESSED', 'DISMISSED'],
            days: 30,
            batchSize: 500,
        });

        expect(deleted).toBe(7);
        const [query] = deleteQueries(client);
        expect(query.text).toContain('status = ANY($1::text[])');
        expect(query.text).toContain("interval '1 day'");
        expect(query.text).toContain('LIMIT $3');
        expect(query.params).toEqual([['PROCESSED', 'DISMISSED'], 30, 500]);
    });

    test('does not touch rows when the table is missing', async () => {
        const client = makeClient({ tableExists: false });
        expect(await deleteTerminal(client, {
            table: 'payment_events', statuses: ['PROCESSED'], days: 30, batchSize: 10,
        })).toBe(0);
        expect(deleteQueries(client)).toHaveLength(0);
    });

    test('rejects unsafe table and column names', async () => {
        const client = makeClient();
        await expect(deleteTerminal(client, {
            table: 'payment_events; DROP TABLE users', statuses: ['PROCESSED'], days: 30, batchSize: 10,
        })).rejects.toThrow('Unsafe table name');
        await expect(deleteTerminal(client, {
            table: 'payment_events', statuses: ['PROCESSED'], days: 30, batchSize: 10, ageColumn: 'created_at; DROP TABLE users',
        })).rejects.toThrow('Unsafe column name');
        expect(client.queries).toHaveLength(0);
    });
});

describe('deleteByAge', () => {
    test('is a no-op when the window is disabled', async () => {
        const client = makeClient();
        expect(await deleteByAge(client, { table: 'admin_audit_log', days: 0, batchSize: 10 })).toBe(0);
        expect(client.queries).toHaveLength(0);
    });

    test('deletes by age with no status predicate', async () => {
        const client = makeClient({ rows: 3 });
        expect(await deleteByAge(client, {
            table: 'admin_audit_log', days: 365, batchSize: 100,
        })).toBe(3);

        const [query] = deleteQueries(client);
        expect(query.text).not.toContain('status');
        expect(query.params).toEqual([365, 100]);
    });
});

describe('retention passes', () => {
    test('tenant pass only deletes terminal rows and skips audit logs by default', async () => {
        const client = makeClient();
        withTransaction.mockImplementation((callback) => callback(client));

        const deleted = await runTenantRetention();

        expect(deleted.payment_events).toBe(1);
        expect(deleted.admin_audit_log).toBeUndefined();
        expect(client.queries.some((query) => query.text.includes('admin_audit_log'))).toBe(false);

        const payment = deleteQueries(client).find((query) => query.text.includes('payment_events'));
        expect(payment.params[0]).toEqual(['PROCESSED', 'DISMISSED']);
        const provisioning = deleteQueries(client).find((query) => query.text.includes('provisioning_queue'));
        expect(provisioning.params[0]).toEqual(['SUCCESS', 'FAILED_PERMANENTLY']);
        const notifications = deleteQueries(client).find((query) => query.text.includes('subscriber_notifications'));
        expect(notifications.params).toEqual([['SENT', 'FAILED', 'CANCELLED'], 90, 1000]);
    });

    test('tenant pass deletes audit logs only when configured', async () => {
        config.retention.auditLogDays = 90;
        const client = makeClient();
        withTransaction.mockImplementation((callback) => callback(client));

        const deleted = await runTenantRetention();

        expect(deleted.admin_audit_log).toBe(1);
        const audit = deleteQueries(client).find((query) => query.text.includes('admin_audit_log'));
        expect(audit.params).toEqual([90, 1000]);
    });

    test('clamps a non-positive batch size instead of deleting without a limit', async () => {
        config.retention.batchSize = 0;
        const client = makeClient();
        withTransaction.mockImplementation((callback) => callback(client));

        await runTenantRetention();

        const payment = deleteQueries(client).find((query) => query.text.includes('payment_events'));
        expect(payment.params[2]).toBe(5000);
    });

    test('platform pass only deletes terminal platform rows', async () => {
        const client = makeClient();
        registryTransaction.mockImplementation((callback) => callback(client));

        const deleted = await runPlatformRetention();

        expect(deleted.notification_outbox).toBe(1);
        expect(deleted.acs_actions).toBe(1);
        expect(deleted.audit_log).toBeUndefined();

        const notifications = deleteQueries(client).find((query) => query.text.includes('notification_outbox'));
        expect(notifications.params[0]).toEqual(['SENT', 'FAILED', 'SKIPPED']);
        const events = deleteQueries(client).find((query) => query.text.includes('platform.payment_events'));
        expect(events.params[0]).toEqual(['PROCESSED']);
    });

    test('aggregates tenant and platform deletions and logs failures', async () => {
        forEachTenant.mockImplementation(async (task) => task());
        withTransaction.mockImplementation((callback) => callback(makeClient()));
        registryTransaction.mockImplementation((callback) => callback(makeClient()));

        const ok = await runRetentionPass();
        expect(ok.total).toBe(8);
        expect(ok.failures).toBe(0);

        forEachTenant.mockRejectedValue(new Error('tenant offline'));
        const failed = await runRetentionPass();
        expect(failed.total).toBe(3);
        expect(failed.failures).toBe(1);
        expect(logger.error).toHaveBeenCalled();
    });

    test('startRetentionWorker schedules passes and can be stopped', async () => {
        jest.useFakeTimers();
        try {
            forEachTenant.mockResolvedValue();
            registryTransaction.mockImplementation((callback) => callback(makeClient()));

            const handle = startRetentionWorker();
            await jest.advanceTimersByTimeAsync(0);
            expect(forEachTenant).toHaveBeenCalledTimes(1);

            await jest.advanceTimersByTimeAsync(config.retention.intervalMs);
            expect(forEachTenant).toHaveBeenCalledTimes(2);

            clearInterval(handle);
        } finally {
            jest.useRealTimers();
        }
    });
});
