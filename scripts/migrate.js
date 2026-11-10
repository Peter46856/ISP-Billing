'use strict';

/**
 * scripts/migrate.js
 *
 * Runs pending tenant and platform migrations without starting the web app.
 * Safe to run before deploying new code:
 *
 *   node scripts/migrate.js --dry-run   # list pending migrations only
 *   node scripts/migrate.js             # apply them
 *
 * Everything runs inside one transaction with the same advisory lock used by
 * application startup, so a failure rolls back the whole run.
 */

const { getPool, closeDatabase, describeConnectionError } = require('../db');
const migrations = require('../db/migrations');

function setSearchPath(client, schema) {
    if (!/^(public|isp_[a-f0-9]{32})$/.test(schema)) throw new Error(`Refusing unsafe schema name: ${schema}`);
    return client.query("SELECT set_config('search_path', $1, true)", [`${schema}, pg_catalog, pg_temp`]);
}

async function main() {
    const dryRun = process.argv.includes('--dry-run');
    const client = await getPool().connect();
    let pendingTotal = 0;

    try {
        await client.query('BEGIN');
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('hotspot-schema-migration', 0))");

        await setSearchPath(client, 'public');
        if (dryRun) {
            const pending = await migrations.pendingMigrations(client, {
                directory: migrations.TENANT_DIR,
                ledgerTable: migrations.TENANT_LEDGER,
            });
            pendingTotal += pending.length;
            console.log(`public: ${pending.length ? pending.join(', ') : 'up to date'}`);
        } else {
            const result = await migrations.runTenantMigrations(client);
            console.log(`public: ${result.applied.length ? `applied ${result.applied.join(', ')}` : 'up to date'}`);
        }

        if (dryRun) {
            const pending = await migrations.pendingMigrations(client, {
                directory: migrations.PLATFORM_DIR,
                ledgerTable: migrations.PLATFORM_LEDGER,
            });
            pendingTotal += pending.length;
            console.log(`platform: ${pending.length ? pending.join(', ') : 'up to date'}`);
        } else {
            const result = await migrations.runPlatformMigrations(client);
            console.log(`platform: ${result.applied.length ? `applied ${result.applied.join(', ')}` : 'up to date'}`);
        }

        const tenants = await client.query(
            "SELECT schema_name FROM platform.tenants WHERE schema_name <> 'public' ORDER BY schema_name"
        ).catch(() => ({ rows: [] }));

        for (const tenant of tenants.rows) {
            await setSearchPath(client, tenant.schema_name);
            if (dryRun) {
                const pending = await migrations.pendingMigrations(client, {
                    directory: migrations.TENANT_DIR,
                    ledgerTable: migrations.TENANT_LEDGER,
                });
                pendingTotal += pending.length;
                console.log(`${tenant.schema_name}: ${pending.length ? pending.join(', ') : 'up to date'}`);
            } else {
                const result = await migrations.runTenantMigrations(client);
                console.log(`${tenant.schema_name}: ${result.applied.length ? `applied ${result.applied.join(', ')}` : 'up to date'}`);
            }
        }

        await client.query(dryRun ? 'ROLLBACK' : 'COMMIT');
        console.log(dryRun
            ? `Dry run complete: ${pendingTotal} pending migration(s); nothing was written.`
            : 'Migrations committed.');
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

main()
    .catch((err) => { console.error('Migration failed:', describeConnectionError(err)); process.exitCode = 1; })
    .finally(closeDatabase);
