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

describeDb('billing reversal ledger against real Postgres', () => {
    const ids = {
        subscriber: '11111111-1111-4111-8111-111111111111',
        service: '22222222-2222-4222-8222-222222222222',
        invoice: '33333333-3333-4333-8333-333333333333',
        receipt: '44444444-4444-4444-8444-444444444444',
        allocation: '55555555-5555-4555-8555-555555555555',
    };

    beforeAll(async () => {
        if (!CONNECTION) return;
        const schemaSql = fs.readFileSync(path.resolve(__dirname, '..', '..', 'db', 'schema.sql'), 'utf8');
        // Apply twice: production startup re-runs this file, so the appended
        // view definitions must stay replaceable in their original column order.
        await withSchema((client) => client.query(schemaSql));
        await withSchema((client) => client.query(schemaSql));
        await withSchema(async (client) => {
            await client.query(`INSERT INTO pricing_plans (plan_name, price_kes, speed_limit_up_down, session_duration_mins)
                VALUES ('IT reversal plan', 100, '10M/10M', 43200)`);
            await client.query(`INSERT INTO subscribers (id, external_reference, display_name, phone)
                VALUES ($1, 'IT-REV-1', 'Reversal Customer', '254712345678')`, [ids.subscriber]);
            await client.query(`INSERT INTO subscriber_services (id, subscriber_id, service_reference, access_type, plan_id)
                VALUES ($1, $2, 'IT-REV-SVC', 'PPPOE', (SELECT id FROM pricing_plans WHERE plan_name = 'IT reversal plan'))`,
            [ids.service, ids.subscriber]);
            await client.query(`INSERT INTO billing_invoices
                (id, subscriber_id, service_id, request_key, request_hash, description, period_start, period_end, due_date, subtotal_minor, tax_bps, tax_minor, total_minor)
                VALUES ($1, $2, $3, 'it-reversal-invoice', repeat('a', 64), 'IT reversal invoice', '2026-01-01', '2026-01-31', '2026-01-01', 10000, 0, 0, 10000)`,
            [ids.invoice, ids.subscriber, ids.service]);
            await client.query(`INSERT INTO billing_receipts (id, subscriber_id, source, external_reference, amount_minor, reason)
                VALUES ($1, $2, 'CASH_MANUAL', 'IT-REV-CASH-1', 10000, 'Cash counted for the reversal integration test')`,
            [ids.receipt, ids.subscriber]);
            await client.query(`INSERT INTO billing_allocations (id, receipt_id, invoice_id, request_key, amount_minor, reason)
                VALUES ($1, $2, $3, 'it-reversal-allocation', 6000, 'Partial payment for the reversal integration test')`,
            [ids.allocation, ids.receipt, ids.invoice]);
        });
    });

    async function balance(statement, params) {
        return withSchema(async (client) => (await client.query(statement, params)).rows[0]);
    }

    test('an allocation reversal re-opens the invoice and frees the receipt', async () => {
        const invoice = await balance('SELECT paid_minor::text, outstanding_minor::text, payment_status FROM billing_invoice_balances WHERE id = $1', [ids.invoice]);
        expect(invoice).toEqual({ paid_minor: '6000', outstanding_minor: '4000', payment_status: 'PARTIAL' });

        await withSchema(async (client) => {
            await client.query(`INSERT INTO billing_reversals (kind, allocation_id, receipt_id, invoice_id, request_key, amount_minor, reason)
                VALUES ('ALLOCATION', $1, $2, $3, 'it-reversal-allocation-1', 6000, 'Integration test reverses the allocation')`,
            [ids.allocation, ids.receipt, ids.invoice]);
            await client.query(`INSERT INTO billing_receipt_auto_holds (receipt_id, reason) VALUES ($1, 'Allocation reversed')`, [ids.receipt]);
        });

        const reverted = await balance('SELECT paid_minor::text, outstanding_minor::text, payment_status FROM billing_invoice_balances WHERE id = $1', [ids.invoice]);
        expect(reverted).toEqual({ paid_minor: '0', outstanding_minor: '10000', payment_status: 'UNPAID' });
        const receipt = await balance('SELECT allocated_minor::text, unallocated_minor::text, reversed_minor::text, receipt_reversed FROM billing_receipt_balances WHERE id = $1', [ids.receipt]);
        expect(receipt).toEqual({ allocated_minor: '0', unallocated_minor: '10000', reversed_minor: '6000', receipt_reversed: false });
    });

    test('a receipt reversal offsets the remaining receipt value', async () => {
        await withSchema((client) => client.query(`INSERT INTO billing_reversals (kind, receipt_id, request_key, amount_minor, reason)
            VALUES ('RECEIPT', $1, 'it-reversal-receipt-1', 10000, 'Integration test reverses the receipt')`, [ids.receipt]));
        const receipt = await balance('SELECT allocated_minor::text, unallocated_minor::text, reversed_minor::text, receipt_reversed FROM billing_receipt_balances WHERE id = $1', [ids.receipt]);
        expect(receipt).toEqual({ allocated_minor: '0', unallocated_minor: '0', reversed_minor: '16000', receipt_reversed: true });
    });

    test('the original allocation is immutable and a receipt reverses once', async () => {
        await expect(withSchema((client) => client.query('UPDATE billing_allocations SET amount_minor = 1 WHERE id = $1', [ids.allocation])))
            .rejects.toThrow(/immutable/);
        const duplicate = withSchema((client) => client.query(`INSERT INTO billing_reversals (kind, receipt_id, request_key, amount_minor, reason)
            VALUES ('RECEIPT', $1, 'it-reversal-receipt-2', 10000, 'A second receipt reversal must fail')`, [ids.receipt]));
        await expect(duplicate).rejects.toMatchObject({ code: '23505' });
    });
});

describeDb('credit notes against real Postgres', () => {
    const ids = {
        subscriber: '61111111-1111-4111-8111-111111111111',
        service: '62222222-2222-4222-8222-222222222222',
        invoice: '63333333-3333-4333-8333-333333333333',
        credit: '64444444-4444-4444-8444-444444444444',
    };

    beforeAll(async () => {
        if (!CONNECTION) return;
        const schemaSql = fs.readFileSync(path.resolve(__dirname, '..', '..', 'db', 'schema.sql'), 'utf8');
        await withSchema((client) => client.query(schemaSql));
        await withSchema((client) => client.query(schemaSql));
        await withSchema((client) => applyMigrations(client, {
            directory: path.resolve(__dirname, '..', '..', 'db', 'migrations', 'tenant'),
            ledgerTable: 'schema_migrations',
            logger: { log() {} },
        }));
        await withSchema(async (client) => {
            await client.query(`INSERT INTO pricing_plans (plan_name, price_kes, speed_limit_up_down, session_duration_mins)
                VALUES ('IT credit plan', 100, '10M/10M', 43200)`);
            await client.query(`INSERT INTO subscribers (id, external_reference, display_name, phone)
                VALUES ($1, 'IT-CREDIT-1', 'Credit Customer', '254712345678')`, [ids.subscriber]);
            await client.query(`INSERT INTO subscriber_services (id, subscriber_id, service_reference, access_type, plan_id)
                VALUES ($1, $2, 'IT-CREDIT-SVC', 'PPPOE', (SELECT id FROM pricing_plans WHERE plan_name = 'IT credit plan'))`,
            [ids.service, ids.subscriber]);
            await client.query(`INSERT INTO billing_invoices
                (id, subscriber_id, service_id, request_key, request_hash, description, period_start, period_end, due_date, subtotal_minor, tax_bps, tax_minor, total_minor)
                VALUES ($1, $2, $3, 'it-credit-invoice', repeat('b', 64), 'IT credit invoice', '2026-01-01', '2026-01-31', '2026-01-01', 10000, 0, 0, 10000)`,
            [ids.invoice, ids.subscriber, ids.service]);
        });
    });

    async function balance(statement, params) {
        return withSchema(async (client) => (await client.query(statement, params)).rows[0]);
    }

    test('a credit note reduces the balance without editing the invoice', async () => {
        await withSchema((client) => client.query(`INSERT INTO billing_credit_notes
            (id, subscriber_id, service_id, invoice_id, request_key, request_hash, category, amount_minor, reason)
            VALUES ($1, $2, $3, $4, 'it-credit-note-1', repeat('c', 64), 'GOODWILL', 4000, 'Approved integration test credit')`,
        [ids.credit, ids.subscriber, ids.service, ids.invoice]));
        const partial = await balance(`SELECT total_minor::text, paid_minor::text, credited_minor::text,
            outstanding_minor::text, payment_status FROM billing_invoice_balances WHERE id = $1`, [ids.invoice]);
        expect(partial).toEqual({
            total_minor: '10000', paid_minor: '0', credited_minor: '4000',
            outstanding_minor: '6000', payment_status: 'PARTIAL',
        });

        await withSchema((client) => client.query(`INSERT INTO billing_credit_notes
            (subscriber_id, service_id, invoice_id, request_key, request_hash, category, amount_minor, reason)
            VALUES ($1, $2, $3, 'it-credit-note-2', repeat('d', 64), 'WRITE_OFF', 6000, 'Approved integration test write-off')`,
        [ids.subscriber, ids.service, ids.invoice]));
        const settled = await balance(`SELECT total_minor::text, paid_minor::text, credited_minor::text,
            outstanding_minor::text, payment_status FROM billing_invoice_balances WHERE id = $1`, [ids.invoice]);
        expect(settled).toEqual({
            total_minor: '10000', paid_minor: '0', credited_minor: '10000',
            outstanding_minor: '0', payment_status: 'PAID',
        });
    });

    test('a credit note is immutable and cannot reuse a request key', async () => {
        await expect(withSchema((client) => client.query('UPDATE billing_credit_notes SET amount_minor = 1 WHERE id = $1', [ids.credit])))
            .rejects.toThrow(/immutable/);
        await expect(withSchema((client) => client.query('DELETE FROM billing_credit_notes WHERE id = $1', [ids.credit])))
            .rejects.toThrow(/immutable/);
        const duplicate = withSchema((client) => client.query(`INSERT INTO billing_credit_notes
            (subscriber_id, service_id, invoice_id, request_key, request_hash, category, amount_minor, reason)
            VALUES ($1, $2, $3, 'it-credit-note-1', repeat('e', 64), 'DISCOUNT', 100, 'Duplicate integration test request key')`,
        [ids.subscriber, ids.service, ids.invoice]));
        await expect(duplicate).rejects.toMatchObject({ code: '23505' });
    });
});
