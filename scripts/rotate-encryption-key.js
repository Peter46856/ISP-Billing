'use strict';

/**
 * scripts/rotate-encryption-key.js
 *
 * Re-encrypts every AES-256-GCM secret at rest from an old
 * VOUCHER_ENCRYPTION_KEY to a new one. Use this after a key is exposed, or
 * during planned key rotation.
 *
 * Usage (PowerShell):
 *   $env:OLD_VOUCHER_ENCRYPTION_KEY='<old 64 hex chars>'
 *   $env:NEW_VOUCHER_ENCRYPTION_KEY='<new 64 hex chars>'
 *   node scripts/rotate-encryption-key.js --dry-run
 *   node scripts/rotate-encryption-key.js
 *
 * The run is transactional per schema: if any row fails, that schema rolls
 * back and the script exits non-zero. Take a database backup first.
 */

const crypto = require('crypto');
const { getPool, closeDatabase } = require('../db');

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const CIPHERTEXT = /^[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/i;

function keyFromEnv(name) {
    const value = process.env[name];
    if (typeof value !== 'string' || !/^[0-9a-f]{64}$/i.test(value)) {
        throw new Error(`${name} must be exactly 64 hex characters (32 bytes).`);
    }
    return Buffer.from(value, 'hex');
}

function decrypt(text, key) {
    const [ivHex, tagHex, dataHex] = String(text).split(':');
    const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString('utf8');
}

function encrypt(plaintext, key) {
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
    const data = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
    return `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${data.toString('hex')}`;
}

async function tableExists(client, schema, table) {
    const result = await client.query('SELECT to_regclass($1) AS name', [`"${schema}"."${table}"`]);
    return Boolean(result.rows[0]?.name);
}

async function reencryptColumn(client, { schema, table, idColumn, column, oldKey, newKey, dryRun, label }) {
    if (!await tableExists(client, schema, table)) return { scanned: 0, updated: 0 };
    const rows = await client.query(`SELECT ${idColumn} AS id, ${column} AS value FROM "${schema}"."${table}" WHERE ${column} IS NOT NULL`);
    let updated = 0;
    for (const row of rows.rows) {
        if (!CIPHERTEXT.test(String(row.value))) continue;
        let current;
        try { current = decrypt(row.value, oldKey); }
        catch (_err) {
            try { decrypt(row.value, newKey); continue; } // already rotated
            catch (_newErr) {
                throw new Error(`${label}: cannot decrypt ${table}.${column} id=${row.id} with the old or new key.`);
            }
        }
        if (!dryRun) {
            await client.query(`UPDATE "${schema}"."${table}" SET ${column} = $1 WHERE ${idColumn} = $2`, [encrypt(current, newKey), row.id]);
        }
        updated += 1;
    }
    return { scanned: rows.rowCount, updated };
}

async function reencryptJsonColumn(client, { schema, table, idColumn, column, fields, oldKey, newKey, dryRun, label }) {
    if (!await tableExists(client, schema, table)) return { scanned: 0, updated: 0 };
    const rows = await client.query(`SELECT ${idColumn} AS id, ${column} AS value FROM "${schema}"."${table}" WHERE ${column} IS NOT NULL`);
    let updated = 0;
    for (const row of rows.rows) {
        const value = row.value || {};
        let changed = false;
        for (const field of fields) {
            if (!value[field] || !CIPHERTEXT.test(String(value[field]))) continue;
            let current;
            try { current = decrypt(value[field], oldKey); }
            catch (_err) {
                try { decrypt(value[field], newKey); continue; }
                catch (_newErr) { throw new Error(`${label}: cannot decrypt ${table}.${column}.${field} id=${row.id}.`); }
            }
            value[field] = encrypt(current, newKey);
            changed = true;
        }
        if (!changed) continue;
        if (!dryRun) {
            await client.query(`UPDATE "${schema}"."${table}" SET ${column} = $1 WHERE ${idColumn} = $2`, [JSON.stringify(value), row.id]);
        }
        updated += 1;
    }
    return { scanned: rows.rowCount, updated };
}

async function rotateSchema(client, schema, oldKey, newKey, dryRun) {
    if (!/^(public|isp_[a-f0-9]{32})$/.test(schema)) throw new Error(`Refusing unsafe schema name: ${schema}`);
    await client.query('BEGIN');
    try {
        await client.query(`SET LOCAL search_path TO "${schema}", pg_catalog, pg_temp`);
        const results = {};
        results.hotspot_users = await reencryptColumn(client, { schema, table: 'hotspot_users', idColumn: 'id', column: 'password', oldKey, newKey, dryRun, label: schema });
        results.network_access_servers = await reencryptColumn(client, { schema, table: 'network_access_servers', idColumn: 'id', column: 'encrypted_password', oldKey, newKey, dryRun, label: schema });
        results.service_network_configs = await reencryptColumn(client, { schema, table: 'service_network_configs', idColumn: 'service_id', column: 'encrypted_password', oldKey, newKey, dryRun, label: schema });
        results.gateways_config = await reencryptJsonColumn(client, {
            schema, table: 'gateways_config', idColumn: 'id', column: 'credentials_json',
            fields: ['consumer_secret', 'passkey', 'webhook_secret', 'router_pass', 'api_key'],
            oldKey, newKey, dryRun, label: schema,
        });
        await client.query(dryRun ? 'ROLLBACK' : 'COMMIT');
        return results;
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    }
}

async function rotatePlatform(client, oldKey, newKey, dryRun) {
    await client.query('BEGIN');
    try {
        const results = {};
        results.payment_gateways = await reencryptJsonColumn(client, {
            schema: 'platform', table: 'payment_gateways', idColumn: 'provider_name', column: 'credentials_json',
            fields: ['consumer_secret', 'passkey'], oldKey, newKey, dryRun, label: 'platform',
        });
        results.notification_gateways = await reencryptJsonColumn(client, {
            schema: 'platform', table: 'notification_gateways', idColumn: 'provider_name', column: 'credentials_json',
            fields: ['api_key'], oldKey, newKey, dryRun, label: 'platform',
        });
        results.whatsapp_cloud_gateway = await reencryptColumn(client, { schema: 'platform', table: 'whatsapp_cloud_gateway', idColumn: 'singleton', column: 'encrypted_access_token', oldKey, newKey, dryRun, label: 'platform' });
        results.acs_connection = await reencryptColumn(client, { schema: 'platform', table: 'acs_connection', idColumn: 'singleton', column: 'encrypted_password', oldKey, newKey, dryRun, label: 'platform' });
        await client.query(dryRun ? 'ROLLBACK' : 'COMMIT');
        return results;
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    }
}

async function main() {
    const dryRun = process.argv.includes('--dry-run');
    const oldKey = keyFromEnv('OLD_VOUCHER_ENCRYPTION_KEY');
    const newKey = keyFromEnv('NEW_VOUCHER_ENCRYPTION_KEY');
    if (oldKey.equals(newKey)) throw new Error('The old and new keys are identical.');

    const pool = getPool();
    const client = await pool.connect();
    try {
        let schemas = ['public'];
        const tenants = await client.query("SELECT schema_name FROM platform.tenants ORDER BY schema_name").catch(() => ({ rows: [] }));
        for (const row of tenants.rows) if (!schemas.includes(row.schema_name)) schemas.push(row.schema_name);

        for (const schema of schemas) {
            const results = await rotateSchema(client, schema, oldKey, newKey, dryRun);
            console.log(`${dryRun ? '[DRY RUN] ' : ''}schema ${schema}:`, JSON.stringify(results));
        }
        const platform = await rotatePlatform(client, oldKey, newKey, dryRun);
        console.log(`${dryRun ? '[DRY RUN] ' : ''}schema platform:`, JSON.stringify(platform));
        console.log(dryRun ? 'Dry run complete; nothing was written.' : 'Key rotation committed.');
    } finally {
        client.release();
    }
}

main()
    .catch((err) => { console.error('Rotation failed:', err.message); process.exitCode = 1; })
    .finally(closeDatabase);
