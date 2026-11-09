'use strict';
jest.mock('../config/env', () => ({ env: 'test', db: { host: 'localhost', port: 5433, user: 'test', password: 'secret', database: 'test', ssl: false, pool: {}, startupRetry: { maxAttempts: 1, delayMs: 0 } } }));
jest.mock('pg', () => ({ Pool: jest.fn() }));
const { Pool } = require('pg');
const { initializeDatabase, closeDatabase } = require('../db');
beforeEach(() => { jest.spyOn(console, 'log').mockImplementation(() => {}); jest.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(async () => { await closeDatabase(); jest.restoreAllMocks(); });
test('blank aggregate connection errors report the actual refusal code', async () => {
    const err = Object.assign(new AggregateError([Object.assign(new Error(''), { code: 'ECONNREFUSED' })], ''), { code: 'ECONNREFUSED' });
    Pool.mockImplementation(() => ({ on: jest.fn(), connect: jest.fn().mockRejectedValue(err), end: jest.fn() }));
    await expect(initializeDatabase()).rejects.toThrow('Last error: ECONNREFUSED');
    expect(console.warn.mock.calls[0][0]).toContain('failed: ECONNREFUSED');
    expect(console.warn.mock.calls[0][0]).not.toContain('secret');
});
test('nested connection codes are reported when aggregate has no code', async () => {
    const err = new AggregateError([Object.assign(new Error(''), { code: 'ETIMEDOUT' })], '');
    Pool.mockImplementation(() => ({ on: jest.fn(), connect: jest.fn().mockRejectedValue(err), end: jest.fn() }));
    await expect(initializeDatabase()).rejects.toThrow('Last error: ETIMEDOUT');
});
