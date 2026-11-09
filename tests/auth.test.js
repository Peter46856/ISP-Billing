'use strict';

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { requireAdminAuth } = require('../middleware/auth');
const config = require('../config/env');

function buildProtectedApp() {
    const app = express();
    app.get('/protected', requireAdminAuth, (req, res) => {
        res.status(200).json({ ok: true, admin: req.admin.sub });
    });
    return app;
}

describe('requireAdminAuth middleware', () => {
    test('rejects requests with no Authorization header', async () => {
        const app = buildProtectedApp();
        const res = await request(app).get('/protected');
        expect(res.status).toBe(401);
    });

    test('rejects malformed Authorization header', async () => {
        const app = buildProtectedApp();
        const res = await request(app).get('/protected').set('Authorization', 'NotBearer sometoken');
        expect(res.status).toBe(401);
    });

    test('rejects an invalid/tampered token', async () => {
        const app = buildProtectedApp();
        const res = await request(app).get('/protected').set('Authorization', 'Bearer invalid.token.value');
        expect(res.status).toBe(401);
    });

    test('rejects an expired token', async () => {
        const app = buildProtectedApp();
        const expiredToken = jwt.sign({ sub: 'admin' }, config.auth.jwtSecret, { expiresIn: '-10s' });
        const res = await request(app).get('/protected').set('Authorization', `Bearer ${expiredToken}`);
        expect(res.status).toBe(401);
    });

    test('accepts a valid token and attaches req.admin', async () => {
        const app = buildProtectedApp();
        const validToken = jwt.sign({ sub: 'admin', role: 'admin' }, config.auth.jwtSecret, { expiresIn: '1h' });
        const res = await request(app).get('/protected').set('Authorization', `Bearer ${validToken}`);
        expect(res.status).toBe(200);
        expect(res.body.admin).toBe('admin');
    });
});
