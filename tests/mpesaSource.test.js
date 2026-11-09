'use strict';

jest.mock('../config/env', () => ({
    isProduction: false,
    mpesaTrustedIps: [],
    c2bTrustedIps: [],
}));

const config = require('../config/env');
const {
    verifyMpesaSource,
    isIpAllowed,
    evaluateSource,
} = require('../middleware/verifyMpesaSource');
const { requireC2bSource } = require('../middleware/requireC2bSource');

function response() {
    const res = {
        statusCode: null,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; },
    };
    return res;
}

function request(ip) {
    return { ip };
}

beforeEach(() => {
    config.isProduction = false;
    config.mpesaTrustedIps = [];
    config.c2bTrustedIps = [];
});

describe('isIpAllowed', () => {
    test('matches exact IPs, CIDR blocks and legacy prefixes', () => {
        expect(isIpAllowed('196.201.214.10', ['196.201.214.10'])).toBe(true);
        expect(isIpAllowed('196.201.214.10', ['196.201.214.0/24'])).toBe(true);
        expect(isIpAllowed('196.201.214.10', ['196.201.'])).toBe(true);
        expect(isIpAllowed('196.201.215.10', ['196.201.214.0/24'])).toBe(false);
    });

    test('normalizes IPv4-mapped IPv6 callers', () => {
        expect(isIpAllowed('::ffff:196.201.214.10', ['196.201.214.0/24'])).toBe(true);
    });

    test('supports IPv6 CIDR blocks', () => {
        expect(isIpAllowed('2c0f:fa00::1', ['2c0f:fa00::/32'])).toBe(true);
        expect(isIpAllowed('2c0f:fb00::1', ['2c0f:fa00::/32'])).toBe(false);
    });

    test('rejects malformed entries and empty callers', () => {
        expect(isIpAllowed('196.201.214.10', ['not-an-ip-address'])).toBe(false);
        expect(isIpAllowed('', ['196.201.214.0/24'])).toBe(false);
    });
});

describe('evaluateSource', () => {
    test('fails open only outside production when the allowlist is empty', () => {
        expect(evaluateSource({ ip: '203.0.113.5', allowlist: [], production: false }))
            .toEqual({ allowed: true, reason: 'fail-open-dev' });
        expect(evaluateSource({ ip: '203.0.113.5', allowlist: [], production: true }))
            .toEqual({ allowed: false, reason: 'unconfigured' });
    });

    test('rejects untrusted sources even in development', () => {
        expect(evaluateSource({ ip: '203.0.113.5', allowlist: ['196.201.214.0/24'], production: false }))
            .toEqual({ allowed: false, reason: 'untrusted' });
    });
});

describe('verifyMpesaSource middleware', () => {
    test('accepts a trusted callback', () => {
        config.mpesaTrustedIps = ['196.201.214.0/24'];
        const next = jest.fn();
        verifyMpesaSource(request('196.201.214.10'), response(), next);
        expect(next).toHaveBeenCalled();
    });

    test('returns 403 for an untrusted source instead of acknowledging it', () => {
        config.mpesaTrustedIps = ['196.201.214.0/24'];
        const res = response();
        const next = jest.fn();
        verifyMpesaSource(request('203.0.113.5'), res, next);
        expect(next).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(403);
    });

    test('fails closed with 503 in production when no allowlist is configured', () => {
        config.isProduction = true;
        const res = response();
        const next = jest.fn();
        verifyMpesaSource(request('196.201.214.10'), res, next);
        expect(next).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(503);
    });
});

describe('requireC2bSource middleware', () => {
    test('always rejects an empty allowlist', () => {
        const res = response();
        requireC2bSource(request('196.201.214.10'), res, jest.fn());
        expect(res.statusCode).toBe(503);
    });

    test('rejects malformed allowlist entries', () => {
        config.c2bTrustedIps = ['not-an-ip'];
        const res = response();
        requireC2bSource(request('196.201.214.10'), res, jest.fn());
        expect(res.statusCode).toBe(503);
    });

    test('accepts and rejects based on the configured CIDR list', () => {
        config.c2bTrustedIps = ['196.201.214.0/24'];
        const okNext = jest.fn();
        requireC2bSource(request('196.201.214.10'), response(), okNext);
        expect(okNext).toHaveBeenCalled();

        const res = response();
        requireC2bSource(request('203.0.113.5'), res, jest.fn());
        expect(res.statusCode).toBe(403);
    });
});
