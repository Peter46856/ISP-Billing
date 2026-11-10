'use strict';

/**
 * db/index.js
 *
 * CANONICAL DATABASE MODULE PATH.
 * Every other file in this project imports this module as `require('../db')`
 * (or `require('./db')` from server.js at the project root). Do not create
 * a second copy under `database/` — that mismatch was the startup-breaking
 * bug in the previous revision of this project.
 */

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const config = require('../config/env');
const tenancy = require('../utils/tenantContext');
const migrations = require('./migrations');

const SCHEMA_FILE_PATH = path.resolve(__dirname, 'schema.sql');

/** @type {import('pg').Pool | null} */
let pool = null;

function getPool() {
    if (pool) return pool;

    pool = new Pool({
        host: config.db.host,
        port: config.db.port,
        user: config.db.user,
        password: config.db.password,
        database: config.db.database,
        ssl: config.db.ssl ? { rejectUnauthorized: false } : false,
        max: config.db.pool.max,
        min: config.db.pool.min,
        idleTimeoutMillis: config.db.pool.idleTimeoutMillis,
        connectionTimeoutMillis: config.db.pool.connectionTimeoutMillis,
    });

    pool.on('error', (err) => {
        // eslint-disable-next-line no-console
        console.error('[DB] Unexpected error on idle client:', err.message);
    });

    return pool;
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pingDatabase() {
    const client = await getPool().connect();
    try {
        await client.query('SELECT 1');
    } finally {
        client.release();
    }
}

function describeConnectionError(err) {
    const codes = [err?.code, ...(Array.isArray(err?.errors) ? err.errors.map(cause => cause.code) : [])].filter(Boolean);
    return codes.length ? [...new Set(codes)].join(', ') : (err?.message || 'Unknown database connection error');
}

async function connectWithRetry() {
    const { maxAttempts, delayMs } = config.db.startupRetry;
    let lastError = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
            await pingDatabase();
            // eslint-disable-next-line no-console
            console.log(`[DB] Connected to PostgreSQL at ${config.db.host}:${config.db.port}/${config.db.database} (attempt ${attempt}/${maxAttempts})`);
            return;
        } catch (err) {
            lastError = err;
            // eslint-disable-next-line no-console
            console.warn(
                `[DB] Connection attempt ${attempt}/${maxAttempts} failed: ${describeConnectionError(err)}. Retrying in ${delayMs}ms...`
            );
            if (attempt < maxAttempts) await sleep(delayMs);
        }
    }

    throw new Error(
        `[DB] Could not connect to PostgreSQL after ${maxAttempts} attempts. Last error: ${describeConnectionError(lastError)}`
    );
}

async function runSchemaMigration() {
    if (!fs.existsSync(SCHEMA_FILE_PATH)) {
        throw new Error(`[DB] Schema file not found at ${SCHEMA_FILE_PATH}`);
    }

    const schemaSql = fs.readFileSync(SCHEMA_FILE_PATH, 'utf8');
    const client = await getPool().connect();

    try {
        await client.query('BEGIN');
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('hotspot-schema-migration', 0))");
        await client.query(schemaSql);
        await migrations.runTenantMigrations(client);
        await client.query('COMMIT');
        // eslint-disable-next-line no-console
        console.log('[DB] Schema migration completed successfully (tables, indexes, triggers verified/created).');
    } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`[DB] Schema migration failed: ${err.message}`);
    } finally {
        client.release();
    }
}

async function initializeDatabase() {
    // eslint-disable-next-line no-console
    console.log(`[DB] Initializing database connection (env: ${config.env})...`);
    await connectWithRetry();
    if (!tenancy.enabled()) {
        const existing = await registryQuery("SELECT to_regclass('platform.users') AS accounts");
        if (existing.rows[0]?.accounts) throw new Error('Database-backed accounts exist. TENANCY_ENABLED=true is required; legacy login is disabled.');
    }
    await runSchemaMigration();
    if (tenancy.enabled()) {
        await registryTransaction(async client => {
            await client.query("SELECT pg_advisory_xact_lock(hashtextextended('hotspot-schema-migration', 0))");
            await client.query(fs.readFileSync(path.join(__dirname, 'platform.sql'), 'utf8'));
            await migrations.runPlatformMigrations(client);
            await client.query(`INSERT INTO platform.tenants (slug, name, schema_name, legacy_config)
                VALUES ('default', 'Existing ISP', 'public', TRUE) ON CONFLICT (schema_name) DO NOTHING`);
            // Owner enrollment is issued by the trusted local setup CLI.
            const tenants = await client.query("SELECT schema_name FROM platform.tenants WHERE schema_name <> 'public'");
            for (const tenant of tenants.rows) await migrateTenant(client, tenant.schema_name);
        });
    }
}

async function query(text, params = []) {
    const start = Date.now();
    tenancy.requireTenant();
    const result = tenancy.enabled()
        ? await withTransaction(client => client.query(text, params))
        : await getPool().query(text, params);
    const durationMs = Date.now() - start;

    if (config.env === 'development') {
        // eslint-disable-next-line no-console
        console.log(`[DB] Query executed in ${durationMs}ms | rows: ${result.rowCount} | ${text.split('\n')[0]}`);
    }

    return result;
}

async function withTransaction(callback) {
    const tenant = tenancy.requireTenant();
    const client = await getPool().connect();
    try {
        await client.query('BEGIN');
        if (tenant) await client.query("SELECT set_config('search_path', $1, true)", [tenant.schema_name + ', pg_catalog, pg_temp']);
        const result = await callback(client);
        await client.query('COMMIT');
        return result;
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

// Reserved for platform identity/provisioning code; never expose SQL to requests.
async function registryQuery(text, params = []) { return getPool().query(text, params); }
async function registryTransaction(callback) {
    const client = await getPool().connect();
    try { await client.query('BEGIN'); const result = await callback(client); await client.query('COMMIT'); return result; }
    catch (err) { await client.query('ROLLBACK'); throw err; }
    finally { client.release(); }
}
async function migrateTenant(client, schema) {
    if (!/^isp_[a-f0-9]{32}$/.test(schema)) throw new Error('Invalid tenant schema.');
    await client.query('CREATE SCHEMA IF NOT EXISTS "' + schema + '"');
    await client.query('REVOKE ALL ON SCHEMA "' + schema + '" FROM PUBLIC');
    await client.query("SELECT set_config('search_path', $1, true)", [schema + ', pg_catalog, pg_temp']);
    await client.query(fs.readFileSync(SCHEMA_FILE_PATH, 'utf8').replace('CREATE EXTENSION IF NOT EXISTS pgcrypto;', ''));
    await migrations.runTenantMigrations(client);
    await client.query("SELECT set_config('search_path', 'public', true)");
}

async function closeDatabase() {
    if (!pool) return;
    // eslint-disable-next-line no-console
    console.log('[DB] Closing PostgreSQL connection pool...');
    await pool.end();
    pool = null;
}

/**
 * Lightweight health check used by GET /health. Distinct from
 * connectWithRetry (startup) — this is a single fast probe with no retry
 * loop, safe to call on every health-check hit without adding latency.
 */
async function healthCheck() {
    const start = Date.now();
    try {
        await getPool().query('SELECT 1');
        return { healthy: true, latencyMs: Date.now() - start };
    } catch (err) {
        return { healthy: false, error: err.message };
    }
}

module.exports = {
    getPool,
    registryQuery, registryTransaction, migrateTenant,
    initializeDatabase,
    query,
    withTransaction,
    closeDatabase,
    healthCheck,
    describeConnectionError,
};
