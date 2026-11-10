'use strict';

jest.mock('../utils/logger', () => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
}));

const express = require('express');
const request = require('supertest');
const { requestContext } = require('../middleware/requestContext');
const { notFoundHandler, errorHandler } = require('../middleware/httpErrors');
const logger = require('../utils/logger');

function buildApp() {
    const app = express();
    app.use(requestContext);
    app.get('/id', (req, res) => res.json({ id: req.id }));
    app.post('/json', express.json({ limit: '1kb' }), (req, res) => res.json({ ok: true }));
    app.get('/boom', () => { throw new Error('secret internal detail'); });
    app.use(notFoundHandler);
    app.use(errorHandler);
    return app;
}

beforeEach(() => jest.clearAllMocks());

describe('request context', () => {
    test('generates and echoes a request id', async () => {
        const response = await request(buildApp()).get('/id');
        expect(response.status).toBe(200);
        expect(response.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
        expect(response.body.id).toBe(response.headers['x-request-id']);
    });

    test('preserves a safe caller-supplied id', async () => {
        const response = await request(buildApp())
            .get('/id')
            .set('x-request-id', 'checkout-2026.11:0001');
        expect(response.headers['x-request-id']).toBe('checkout-2026.11:0001');
        expect(response.body.id).toBe('checkout-2026.11:0001');
    });

    test('replaces an unsafe or too-short caller id', async () => {
        for (const candidate of ['short', '<script>alert(1)</script>']) {
            const response = await request(buildApp()).get('/id').set('x-request-id', candidate);
            expect(response.headers['x-request-id']).not.toBe(candidate);
            expect(response.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
        }
    });
});

describe('error responses', () => {
    test('404 includes a stable code and request id', async () => {
        const response = await request(buildApp()).get('/missing');
        expect(response.status).toBe(404);
        expect(response.body).toMatchObject({ error: 'Not found.', code: 'NOT_FOUND' });
        expect(response.body.requestId).toBe(response.headers['x-request-id']);
    });

    test('invalid JSON returns 400 with INVALID_JSON', async () => {
        const response = await request(buildApp())
            .post('/json')
            .set('Content-Type', 'application/json')
            .send('{"broken":');
        expect(response.status).toBe(400);
        expect(response.body.code).toBe('INVALID_JSON');
    });

    test('oversized body returns 413 with PAYLOAD_TOO_LARGE', async () => {
        const response = await request(buildApp())
            .post('/json')
            .send({ blob: 'x'.repeat(4096) });
        expect(response.status).toBe(413);
        expect(response.body.code).toBe('PAYLOAD_TOO_LARGE');
    });

    test('unexpected errors return a generic 500 and are logged', async () => {
        const response = await request(buildApp()).get('/boom');
        expect(response.status).toBe(500);
        expect(response.body.code).toBe('INTERNAL_ERROR');
        expect(JSON.stringify(response.body)).not.toContain('secret internal detail');
        expect(logger.error).toHaveBeenCalledWith(
            expect.objectContaining({ requestId: response.headers['x-request-id'] }),
            '[UNHANDLED ERROR]'
        );
    });
});
