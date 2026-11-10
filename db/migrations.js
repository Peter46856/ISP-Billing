'use strict';

/**
 * db/migrations.js
 *
 * Forward-only, checksummed migrations layered on top of the idempotent
 * baseline (`schema.sql` / `platform.sql`).
 *
 * The baseline still runs on every startup and creates the current tables.
 * Every *future* schema change belongs in a numbered file:
 *
 *   db/migrations/tenant/0001_add_something.sql
 *   db/migrations/platform/0001_add_something.sql
 *
 * Files are applied in filename order, once per schema, and recorded in that
 * schema's `schema_migrations` ledger. Editing a file after it has been
 * applied is rejected rather than silently re-run.
 *
 * Functions here never open or commit a transaction. Callers (startup,
 * tenant creation, scripts/migrate.js) own the transaction and advisory lock.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TENANT_DIR = path.resolve(__dirname, 'migrations', 'tenant');
const PLATFORM_DIR = path.resolve(__dirname, 'migrations', 'platform');
const TENANT_LEDGER = 'schema_migrations';
const PLATFORM_LEDGER = 'platform.schema_migrations';
const FILE_PATTERN = /^\d{4}_[a-z0-9_]+\.sql$/i;
const LEDGER_PATTERN = /^(?:[a-z_][a-z0-9_]*\.)?[a-z_][a-z0-9_]*$/;

function normalizeSql(sql) {
    // Git may check files out with CRLF on Windows. Normalize before hashing
    // and executing so the checksum is identical on every platform.
    return String(sql).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

function checksum(sql) {
    return crypto.createHash('sha256').update(sql).digest('hex');
}

function listMigrations(directory) {
    if (!fs.existsSync(directory)) return [];
    return fs.readdirSync(directory)
        .filter((file) => FILE_PATTERN.test(file))
        .sort()
        .map((file) => {
            const sql = normalizeSql(fs.readFileSync(path.join(directory, file), 'utf8'));
            return {
                version: file.replace(/\.sql$/i, ''),
                file,
                sql,
                checksum: checksum(sql),
            };
        });
}

function assertLedger(ledgerTable) {
    if (!LEDGER_PATTERN.test(ledgerTable)) throw new Error(`Unsafe migration ledger name: ${ledgerTable}`);
    return ledgerTable;
}

async function ensureLedger(client, ledgerTable) {
    assertLedger(ledgerTable);
    await client.query(`CREATE TABLE IF NOT EXISTS ${ledgerTable} (
        version TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
}

async function appliedMap(client, ledgerTable) {
    const result = await client.query(`SELECT version, checksum FROM ${ledgerTable}`);
    return new Map(result.rows.map((row) => [row.version, row.checksum]));
}

/**
 * Applies pending migrations. Returns the versions applied by this call.
 * Throws if an already-applied migration's checksum no longer matches.
 */
async function applyMigrations(client, { directory, ledgerTable, logger = console } = {}) {
    const ledger = assertLedger(ledgerTable);
    const migrations = listMigrations(directory);
    if (migrations.length === 0) return { applied: [] };

    await ensureLedger(client, ledger);
    const applied = await appliedMap(client, ledger);
    const appliedNow = [];

    for (const migration of migrations) {
        const previousChecksum = applied.get(migration.version);
        if (previousChecksum !== undefined) {
            if (previousChecksum !== migration.checksum) {
                throw new Error(
                    `Migration ${migration.file} was changed after it was applied. ` +
                    'Add a new numbered migration instead of editing an applied one.'
                );
            }
            continue;
        }
        await client.query(migration.sql);
        await client.query(`INSERT INTO ${ledger} (version, checksum) VALUES ($1, $2)`,
            [migration.version, migration.checksum]);
        appliedNow.push(migration.version);
        logger.log(`[DB] Applied migration ${migration.version} (${ledger}).`);
    }

    return { applied: appliedNow };
}

/**
 * Lists migrations that are not yet recorded, without executing anything.
 * Used by `scripts/migrate.js --dry-run`.
 */
async function pendingMigrations(client, { directory, ledgerTable } = {}) {
    const ledger = assertLedger(ledgerTable);
    const migrations = listMigrations(directory);
    if (migrations.length === 0) return [];

    await ensureLedger(client, ledger);
    const applied = await appliedMap(client, ledger);
    return migrations
        .filter((migration) => !applied.has(migration.version))
        .map((migration) => migration.version);
}

function runTenantMigrations(client, options = {}) {
    return applyMigrations(client, { ...options, directory: TENANT_DIR, ledgerTable: TENANT_LEDGER });
}

function runPlatformMigrations(client, options = {}) {
    return applyMigrations(client, { ...options, directory: PLATFORM_DIR, ledgerTable: PLATFORM_LEDGER });
}

function listTenantMigrations() { return listMigrations(TENANT_DIR); }
function listPlatformMigrations() { return listMigrations(PLATFORM_DIR); }

module.exports = {
    TENANT_DIR,
    PLATFORM_DIR,
    TENANT_LEDGER,
    PLATFORM_LEDGER,
    normalizeSql,
    checksum,
    listMigrations,
    listTenantMigrations,
    listPlatformMigrations,
    applyMigrations,
    pendingMigrations,
    runTenantMigrations,
    runPlatformMigrations,
};
