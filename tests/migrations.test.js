'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
    listMigrations,
    applyMigrations,
    pendingMigrations,
    normalizeSql,
    checksum,
} = require('../db/migrations');

function makeClient() {
    const ledger = new Map();
    return {
        queries: [],
        ledger,
        async query(sql, params = []) {
            const text = String(sql).trim();
            this.queries.push(text);
            if (/^CREATE TABLE IF NOT EXISTS .*schema_migrations/i.test(text)) return { rows: [] };
            if (/^SELECT version, checksum FROM .*schema_migrations/i.test(text)) {
                return { rows: [...ledger.entries()].map(([version, sum]) => ({ version, checksum: sum })) };
            }
            if (/^INSERT INTO .*schema_migrations/i.test(text)) {
                ledger.set(params[0], params[1]);
                return { rows: [] };
            }
            return { rows: [], rowCount: 0 };
        },
    };
}

let directory;
beforeAll(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-migrations-'));
    fs.writeFileSync(path.join(directory, '0002_second.sql'), 'ALTER TABLE things ADD COLUMN IF NOT EXISTS b INT;\n');
    fs.writeFileSync(path.join(directory, '0001_first.sql'), 'CREATE TABLE IF NOT EXISTS things (id INT);\n');
    fs.writeFileSync(path.join(directory, 'README.md'), 'ignored');
});
afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

test('normalizes line endings and BOM for stable checksums', () => {
    const a = normalizeSql('\uFEFFSELECT 1;\r\nSELECT 2;\r\n');
    const b = normalizeSql('SELECT 1;\nSELECT 2;\n');
    expect(a).toBe(b);
    expect(checksum(a)).toBe(checksum(b));
});

test('lists only numbered SQL files in version order', () => {
    expect(listMigrations(directory).map((migration) => migration.version))
        .toEqual(['0001_first', '0002_second']);
});

test('applies pending migrations once and records checksums', async () => {
    const client = makeClient();
    const first = await applyMigrations(client, { directory, ledgerTable: 'schema_migrations', logger: { log() {} } });
    expect(first.applied).toEqual(['0001_first', '0002_second']);
    expect(client.ledger.size).toBe(2);

    const second = await applyMigrations(client, { directory, ledgerTable: 'schema_migrations', logger: { log() {} } });
    expect(second.applied).toEqual([]);
});

test('reports pending migrations without applying them', async () => {
    const client = makeClient();
    expect(await pendingMigrations(client, { directory, ledgerTable: 'schema_migrations' }))
        .toEqual(['0001_first', '0002_second']);
    expect(client.ledger.size).toBe(0);
});

test('rejects an applied migration whose content changed', async () => {
    const client = makeClient();
    await applyMigrations(client, { directory, ledgerTable: 'schema_migrations', logger: { log() {} } });

    const file = path.join(directory, '0001_first.sql');
    const original = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, original + '\n-- edited\n');
    try {
        await expect(applyMigrations(client, { directory, ledgerTable: 'schema_migrations', logger: { log() {} } }))
            .rejects.toThrow('was changed after it was applied');
    } finally {
        fs.writeFileSync(file, original);
    }
});

test('rejects unsafe ledger names', async () => {
    await expect(applyMigrations(makeClient(), { directory, ledgerTable: 'public.schema_migrations; DROP TABLE x' }))
        .rejects.toThrow('Unsafe migration ledger name');
});
