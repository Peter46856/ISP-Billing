'use strict';

/**
 * Real-Postgres integration tests. They only run when TEST_DATABASE_URL is set:
 *
 *   TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/hotspot_test \
 *     npm run test:integration
 *
 * Everything is created inside a throwaway schema and dropped afterwards, so
 * the target database does not need to be empty. Backup coverage additionally
 * requires pg_dump/pg_restore and is skipped when they are not on PATH.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawnSync } = require('child_process');
const { promisify } = require('util');
const { Pool } = require('pg');

const { applyMigrations } = require('../../db/migrations');
const { deleteTerminal, deleteByAge } = require('../../workers/retentionWorker');

const execFileAsync = promisify(execFile);
const CONNECTION = process.env.TEST_DATABASE_URL;
const describeDb = CONNECTION ? describe : describe.skip;

function commandWorks(command, args) {
    return spawnSync(command, args, { stdio: 'ignore' }).status === 0;
}

// The backup script falls back to `wsl pg_dump` on Windows, so the integration
// suite treats that as available tooling too.
const hasPgTools = (commandWorks('pg_dump', ['--version']) && commandWorks('pg_restore', ['--version']))
    || (process.platform === 'win32'
        && commandWorks('wsl', ['-d', 'Ubuntu', '--', 'pg_dump', '--version'])
        && commandWorks('wsl', ['-d', 'Ubuntu', '--', 'pg_restore', '--version']));
const itPg = hasPgTools ? test : test.skip;

let pool;
let schema;

beforeAll(async () => {
    if (!CONNECTION) return;
    pool = new Pool({ connectionString: CONNECTION });
    schema = `it_${crypto.randomBytes(8).toString('hex')}`;
    await pool.query(`CREATE SCHEMA ${schema}`);
});

afterAll(async () => {
    if (!CONNECTION) return;
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.end();
});

async function withSchema(callback) {
    const client = await pool.connect();
    try {
        await client.query(`SET search_path TO ${schema}`);
        return await callback(client);
    } finally {
        client.release();
    }
}

function tempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describeDb('migrations against real Postgres', () => {
    test('applies in order, records checksums, is idempotent and rejects drift', async () => {
        const directory = tempDir('hb-it-migrations-');
        fs.writeFileSync(path.join(directory, '0001_widgets.sql'),
            'CREATE TABLE IF NOT EXISTS widgets (id INT PRIMARY KEY);\n');
        fs.writeFileSync(path.join(directory, '0002_label.sql'),
            'ALTER TABLE widgets ADD COLUMN IF NOT EXISTS label TEXT;\n');

        const options = { directory, ledgerTable: 'schema_migrations', logger: { log() {} } };
        try {
            const first = await withSchema((client) => applyMigrations(client, options));
            expect(first.applied).toEqual(['0001_widgets', '0002_label']);

            const repeated = await withSchema((client) => applyMigrations(client, options));
            expect(repeated.applied).toEqual([]);

            const ledger = await withSchema((client) =>
                client.query('SELECT version FROM schema_migrations ORDER BY version'));
            expect(ledger.rows.map((row) => row.version)).toEqual(['0001_widgets', '0002_label']);

            const columns = await withSchema((client) =>
                client.query("SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'widgets'", [schema]));
            expect(columns.rows.map((row) => row.column_name).sort()).toEqual(['id', 'label']);

            fs.writeFileSync(path.join(directory, '0001_widgets.sql'),
                'CREATE TABLE IF NOT EXISTS widgets (id INT PRIMARY KEY);\n-- edited after apply\n');
            await expect(withSchema((client) => applyMigrations(client, options)))
                .rejects.toThrow('was changed after it was applied');
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });
});

describeDb('retention SQL against real Postgres', () => {
    beforeEach(async () => {
        await withSchema(async (client) => {
            await client.query('DROP TABLE IF EXISTS payment_events, provisioning_queue, admin_audit_log');
            await client.query('CREATE TABLE payment_events (id BIGSERIAL PRIMARY KEY, status TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL)');
            await client.query('CREATE TABLE provisioning_queue (id BIGSERIAL PRIMARY KEY, status TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL)');
            await client.query('CREATE TABLE admin_audit_log (id BIGSERIAL PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL)');
        });
    });

    afterAll(async () => {
        if (!CONNECTION) return;
        await withSchema((client) => client.query('DROP TABLE IF EXISTS payment_events, provisioning_queue, admin_audit_log'));
    });

    test('deletes only old terminal payment events', async () => {
        await withSchema((client) => client.query(`
            INSERT INTO payment_events (status, created_at) VALUES
            ('PROCESSED', NOW() - interval '40 days'),
            ('DISMISSED', NOW() - interval '40 days'),
            ('PROCESSED', NOW() - interval '2 days'),
            ('PENDING',  NOW() - interval '40 days'),
            ('REVIEW',   NOW() - interval '40 days')`));

        const deleted = await withSchema((client) => deleteTerminal(client, {
            table: 'payment_events',
            statuses: ['PROCESSED', 'DISMISSED'],
            days: 30,
            batchSize: 100,
        }));
        expect(deleted).toBe(2);

        const remaining = await withSchema((client) =>
            client.query('SELECT status, count(*)::int AS count FROM payment_events GROUP BY status ORDER BY status'));
        expect(remaining.rows).toEqual([
            { status: 'PENDING', count: 1 },
            { status: 'PROCESSED', count: 1 },
            { status: 'REVIEW', count: 1 },
        ]);
    });

    test('deletes old permanently failed provisioning jobs but keeps pending ones', async () => {
        await withSchema((client) => client.query(`
            INSERT INTO provisioning_queue (status, created_at) VALUES
            ('SUCCESS', NOW() - interval '20 days'),
            ('FAILED_PERMANENTLY', NOW() - interval '20 days'),
            ('PENDING', NOW() - interval '20 days')`));

        const deleted = await withSchema((client) => deleteTerminal(client, {
            table: 'provisioning_queue',
            statuses: ['SUCCESS', 'FAILED_PERMANENTLY'],
            days: 14,
            batchSize: 100,
        }));
        expect(deleted).toBe(2);
        const pending = await withSchema((client) => client.query('SELECT count(*)::int AS count FROM provisioning_queue'));
        expect(pending.rows[0].count).toBe(1);
    });

    test('a zero-day window deletes nothing', async () => {
        await withSchema((client) => client.query(
            "INSERT INTO payment_events (status, created_at) VALUES ('PROCESSED', NOW() - interval '400 days')"));

        const deleted = await withSchema((client) => deleteTerminal(client, {
            table: 'payment_events',
            statuses: ['PROCESSED'],
            days: 0,
            batchSize: 100,
        }));
        expect(deleted).toBe(0);
        const count = await withSchema((client) => client.query('SELECT count(*)::int AS count FROM payment_events'));
        expect(count.rows[0].count).toBe(1);
    });

    test('deletes audit rows by age only when configured', async () => {
        await withSchema((client) => client.query(`
            INSERT INTO admin_audit_log (created_at) VALUES
            (NOW() - interval '400 days'),
            (NOW() - interval '10 days')`));

        expect(await withSchema((client) => deleteByAge(client, {
            table: 'admin_audit_log', days: 0, batchSize: 100,
        }))).toBe(0);
        expect(await withSchema((client) => deleteByAge(client, {
            table: 'admin_audit_log', days: 365, batchSize: 100,
        }))).toBe(1);
    });
});

describeDb('backup script against real Postgres', () => {
    itPg('dumps, verifies and checksums the database', async () => {
        const directory = tempDir('hb-it-backup-');
        const url = new URL(CONNECTION);
        const env = {
            ...process.env,
            DB_HOST: url.hostname,
            DB_PORT: url.port || '5432',
            DB_USER: decodeURIComponent(url.username),
            DB_PASSWORD: decodeURIComponent(url.password),
            DB_NAME: url.pathname.replace(/^\//, ''),
            BACKUP_DIR: directory,
            BACKUP_RETENTION_DAYS: '0',
            BACKUP_UPLOAD_COMMAND: '',
        };
        try {
            const { stdout } = await execFileAsync(
                process.execPath,
                ['scripts/backup-database.js', `${directory}${path.sep}`],
                { cwd: path.resolve(__dirname, '..', '..'), env, timeout: 120000 }
            );
            expect(stdout).toContain('Read-back verification succeeded');
            const files = fs.readdirSync(directory);
            expect(files.some((file) => file.endsWith('.dump'))).toBe(true);
            expect(files.some((file) => file.endsWith('.dump.sha256'))).toBe(true);
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
        }
    }, 180000);
});
