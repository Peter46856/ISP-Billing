'use strict';

const { summarize, timeoutFindings, workerTopology, paymentEnvironmentFinding, main } = require('../scripts/preflight');

describe('preflight helpers', () => {
    test('summarizes check statuses and readiness', () => {
        const result = summarize([
            { status: 'PASS' },
            { status: 'PASS' },
            { status: 'WARN' },
            { status: 'FAIL' },
            { status: 'SKIP' },
        ]);
        expect(result.counts).toEqual({ pass: 2, warn: 1, fail: 1, skip: 1 });
        expect(result.ok).toBe(false);
        expect(summarize([{ status: 'PASS' }, { status: 'WARN' }]).ok).toBe(true);
    });

    test('flags unsafe HTTP timeout combinations', () => {
        expect(timeoutFindings({
            requestTimeoutMs: 30000,
            headersTimeoutMs: 15000,
            keepAliveTimeoutMs: 65000,
            shutdownGraceMs: 12000,
        })).toEqual([]);

        expect(timeoutFindings({
            requestTimeoutMs: 15000,
            headersTimeoutMs: 15000,
            keepAliveTimeoutMs: 1000,
            shutdownGraceMs: 0,
        })).toHaveLength(3);
    });

    test('treats only an explicit false as external worker mode', () => {
        expect(workerTopology(undefined).embedded).toBe(true);
        expect(workerTopology('true').embedded).toBe(true);
        expect(workerTopology('false').embedded).toBe(false);
        expect(workerTopology('false').detail).toContain('separate worker units');
    });

    test('checks the declared M-Pesa environment intent', () => {
        expect(paymentEnvironmentFinding({ nodeEnv: 'production', actual: 'sandbox' }).status).toBe('WARN');
        expect(paymentEnvironmentFinding({
            nodeEnv: 'production', actual: 'sandbox', expected: 'sandbox',
        }).status).toBe('PASS');
        expect(paymentEnvironmentFinding({
            nodeEnv: 'production', actual: 'production', expected: 'sandbox',
        }).status).toBe('FAIL');
        expect(paymentEnvironmentFinding({ nodeEnv: 'staging', actual: 'production' }).status).toBe('WARN');
        expect(paymentEnvironmentFinding({ nodeEnv: 'test', actual: 'sandbox' }).status).toBe('PASS');
    });

    test('--help exits cleanly', async () => {
        const spy = jest.spyOn(console, 'log').mockImplementation(() => {});
        await expect(main(['--help'])).resolves.toBe(0);
        spy.mockRestore();
    });
});
