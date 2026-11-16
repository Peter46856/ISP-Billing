'use strict';

/**
 * scripts/smoke-local.js
 *
 * Boots the real server on a loopback port with background workers disabled,
 * then checks the behaviour that unit tests cannot prove: the HTTP surface,
 * authentication boundaries, stable error codes, request-id handling and
 * baseline security headers.
 *
 *   npm run db:start:local   # once, if the local database is not running
 *   npm run test:smoke
 *
 * The server uses SMOKE_PORT (default 14002), so a normal development server
 * on PORT is never disturbed. No credentials are printed and no domain records
 * are created.
 */

const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { Client } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const config = require('../config/env');

const DEFAULT_PORT = Number(process.env.SMOKE_PORT) || 14002;
const START_TIMEOUT_MS = 45000;
const SHUTDOWN_TIMEOUT_MS = 10000;
const LOG_LIMIT = 200;

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const assert = (condition, message) => { if (!condition) throw new Error(message); };

function portAvailable(port) {
    return new Promise(resolve => {
        const probe = net.createServer();
        probe.unref();
        probe.once('error', () => resolve(false));
        probe.once('listening', () => probe.close(() => resolve(true)));
        probe.listen(port, '127.0.0.1');
    });
}

async function choosePort() {
    for (let port = DEFAULT_PORT; port < DEFAULT_PORT + 25; port += 1) {
        if (await portAvailable(port)) return port;
    }
    throw new Error(`No free loopback port in ${DEFAULT_PORT}-${DEFAULT_PORT + 24}. Set SMOKE_PORT.`);
}

async function databaseReachable() {
    const client = new Client({
        host: config.db.host === 'localhost' ? '127.0.0.1' : config.db.host,
        port: config.db.port,
        user: config.db.user,
        password: config.db.password,
        database: config.db.database,
        connectionTimeoutMillis: 3000,
    });
    try {
        await client.connect();
        await client.query('SELECT 1');
        return true;
    } catch (_err) {
        return false;
    } finally {
        await client.end().catch(() => {});
    }
}

function startServer(port) {
    const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
        cwd: ROOT,
        env: {
            ...process.env,
            HOST: '127.0.0.1',
            PORT: String(port),
            RUN_WORKERS_EMBEDDED: 'false',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
    });
    const lines = [];
    const capture = chunk => {
        for (const line of String(chunk).split(/\r?\n/)) {
            if (!line.trim()) continue;
            lines.push(line);
            if (lines.length > LOG_LIMIT) lines.shift();
        }
    };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    return { child, lines };
}

async function waitForHealth(baseUrl, child) {
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
        if (child.exitCode !== null) {
            throw new Error(`Server exited during startup with code ${child.exitCode}.`);
        }
        try {
            const res = await fetch(`${baseUrl}/health`);
            if (res.status === 200 || res.status === 503) return;
        } catch (_err) {
            // The listener is not accepting connections yet.
        }
        await delay(250);
    }
    throw new Error(`Server did not become reachable within ${START_TIMEOUT_MS / 1000}s.`);
}

async function stopServer(child) {
    if (!child || child.exitCode !== null) return;
    await new Promise(resolve => {
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            resolve();
        }, SHUTDOWN_TIMEOUT_MS);
        timer.unref();
        child.once('exit', () => {
            clearTimeout(timer);
            resolve();
        });
        child.kill('SIGTERM');
    });
}

async function requestJson(baseUrl, pathname, options) {
    const res = await fetch(baseUrl + pathname, options);
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch (_err) { /* Not every response is JSON. */ }
    return { res, body, text };
}

async function main() {
    const port = await choosePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const results = [];

    if (!await databaseReachable()) {
        console.error('[SMOKE] Database is not reachable. Start it with: npm run db:start:local');
        process.exitCode = 1;
        return;
    }

    const server = startServer(port);
    const run = async (name, fn) => {
        try {
            await fn();
            results.push({ name, ok: true });
            console.log(`PASS  ${name}`);
        } catch (err) {
            results.push({ name, ok: false, message: err.message });
            console.error(`FAIL  ${name}\n      ${err.message}`);
        }
    };

    try {
        await waitForHealth(baseUrl, server.child);

        await run('health endpoint reports a healthy database', async () => {
            const { res, body } = await requestJson(baseUrl, '/health');
            assert(res.status === 200, `expected 200, received ${res.status}`);
            assert(body?.application === 'hotspot-billing', 'missing application marker');
            assert(body.status === 'ok', `status is ${body?.status}`);
            assert(body.checks?.database?.healthy === true, 'database probe is not healthy');
            assert(res.headers.get('x-request-id'), 'missing X-Request-Id response header');
        });

        await run('unknown routes return a stable 404 code', async () => {
            const { res, body } = await requestJson(baseUrl, '/smoke-test-not-a-route');
            assert(res.status === 404, `expected 404, received ${res.status}`);
            assert(body?.code === 'NOT_FOUND', `code is ${body?.code}`);
            assert(body.requestId === res.headers.get('x-request-id'), 'body and header request ids differ');
        });

        await run('valid request ids are echoed', async () => {
            const res = await fetch(`${baseUrl}/health`, { headers: { 'X-Request-Id': 'smoke-test-0001' } });
            assert(res.status === 200, `expected 200, received ${res.status}`);
            assert(res.headers.get('x-request-id') === 'smoke-test-0001', 'request id was not echoed');
        });

        await run('invalid request ids are replaced with a UUID', async () => {
            const res = await fetch(`${baseUrl}/health`, { headers: { 'X-Request-Id': 'bad id' } });
            const id = res.headers.get('x-request-id');
            assert(id && id !== 'bad id', 'invalid request id was echoed');
            assert(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id), `not a UUID: ${id}`);
        });

        await run('malformed JSON returns 400 INVALID_JSON', async () => {
            const { res, body } = await requestJson(baseUrl, '/api/admin/login', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: '{broken',
            });
            assert(res.status === 400, `expected 400, received ${res.status}`);
            assert(body?.code === 'INVALID_JSON', `code is ${body?.code}`);
        });

        await run('security headers are present', async () => {
            const res = await fetch(`${baseUrl}/health`);
            assert(res.headers.get('x-content-type-options') === 'nosniff', 'missing nosniff header');
            assert(!res.headers.get('x-powered-by'), 'x-powered-by leaked');
            assert(res.headers.get('content-security-policy'), 'missing content security policy');
        });

        await run('admin portal is served', async () => {
            const res = await fetch(`${baseUrl}/admin/`);
            assert(res.status === 200, `expected 200, received ${res.status}`);
            assert((res.headers.get('content-type') || '').includes('text/html'), 'not an HTML response');
            const text = await res.text();
            assert(text.includes('WebCom'), 'unexpected admin page content');
        });

        await run('comparison pages are served', async () => {
            const res = await fetch(`${baseUrl}/vs/`);
            assert(res.status === 200, `expected 200, received ${res.status}`);
            assert((res.headers.get('content-type') || '').includes('text/html'), 'not an HTML response');
            const text = await res.text();
            assert(text.includes('WebCom vs the alternatives'), 'unexpected comparison hub content');
        });

        const token = config.ops.healthToken;
        await run('metrics requires the ops token', async () => {
            const res = await fetch(`${baseUrl}/metrics`);
            const expected = token ? 401 : 404;
            assert(res.status === expected, `expected ${expected}, received ${res.status}`);
        });

        if (token) {
            await run('metrics are served with the ops token', async () => {
                const res = await fetch(`${baseUrl}/metrics`, { headers: { Authorization: `Bearer ${token}` } });
                assert(res.status === 200, `expected 200, received ${res.status}`);
                assert((res.headers.get('content-type') || '').startsWith('text/plain'), 'not a Prometheus response');
                const text = await res.text();
                assert(text.includes('hotspot_database_healthy'), 'missing database gauge');
            });

            await run('attention endpoint accepts the ops token', async () => {
                const res = await fetch(`${baseUrl}/health/attention`, { headers: { Authorization: `Bearer ${token}` } });
                assert([200, 503].includes(res.status), `expected 200 or 503, received ${res.status}`);
            });
        }
    } catch (err) {
        results.push({ name: 'server startup', ok: false, message: err.message });
        console.error(`FAIL  server startup\n      ${err.message}`);
    } finally {
        await stopServer(server.child);
    }

    const failed = results.filter(result => !result.ok);
    if (failed.length) {
        const tail = server.lines.slice(-30);
        if (tail.length) {
            console.error('\n--- server log (tail) ---');
            for (const line of tail) console.error(line);
        }
    }
    console.log(`\n${results.length - failed.length}/${results.length} smoke checks passed.`);
    if (failed.length) process.exitCode = 1;
}

main().catch(err => {
    console.error(`[SMOKE] ${err.message}`);
    process.exitCode = 1;
});
