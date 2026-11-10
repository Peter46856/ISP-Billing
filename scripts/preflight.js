'use strict';

/**
 * scripts/preflight.js
 *
 * Read-only go-live/staging readiness check. Verifies that the things Tier 1
 * depends on are actually in place before you point real traffic at the app:
 *
 *   - database reachability and server version
 *   - pending / drifted migrations for public, platform and every tenant
 *   - pg_dump / pg_restore availability (native or the WSL fallback)
 *   - backup directory writability and off-box upload configuration
 *   - OPS_HEALTH_TOKEN (otherwise /metrics and /health/attention stay 404)
 *   - M-Pesa / C2B trusted-IP allowlists and callback URL
 *   - worker topology (embedded vs separate units — pick exactly one)
 *   - HTTP timeout and shutdown settings
 *
 * Usage:
 *   npm run preflight
 *   npm run preflight -- --json      # machine-readable output
 *   npm run preflight -- --strict    # warnings also fail (useful in CI)
 *
 * Exit codes: 0 ready, 1 failures (or warnings with --strict), 2 bad config.
 * Nothing is written to the database; the only filesystem write is a probe
 * file in BACKUP_DIR that is deleted immediately.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

let config;
try {
    config = require('../config/env');
} catch (err) {
    console.error(`[FAIL] configuration: ${err.message}`);
    process.exit(2);
}

const PASS = 'PASS';
const WARN = 'WARN';
const FAIL = 'FAIL';
const SKIP = 'SKIP';

function summarize(checks) {
    const counts = { pass: 0, warn: 0, fail: 0, skip: 0 };
    for (const check of checks) counts[check.status.toLowerCase()] += 1;
    return { counts, ok: counts.fail === 0 };
}

function timeoutFindings(server) {
    const findings = [];
    if (server.requestTimeoutMs !== 0 && server.headersTimeoutMs >= server.requestTimeoutMs) {
        findings.push('HTTP_HEADERS_TIMEOUT_MS should stay below HTTP_REQUEST_TIMEOUT_MS');
    }
    if (server.keepAliveTimeoutMs < server.headersTimeoutMs) {
        findings.push('HTTP_KEEP_ALIVE_TIMEOUT_MS should be at least HTTP_HEADERS_TIMEOUT_MS');
    }
    if (!(server.shutdownGraceMs > 0)) {
        findings.push('SHUTDOWN_GRACE_MS should be a positive number of milliseconds');
    }
    return findings;
}

function workerTopology(raw) {
    const embedded = raw !== 'false';
    return {
        embedded,
        detail: embedded
            ? 'embedded in the server process — do not enable the worker units at the same time'
            : 'separate worker units — keep RUN_WORKERS_EMBEDDED=false in the app unit and start each worker once',
    };
}

function toolVersion(command, args) {
    const result = spawnSync(command, args, { encoding: 'utf8', timeout: 15000 });
    if (result.status !== 0) return null;
    return (result.stdout || '').trim().split('\n')[0] || `${command} available`;
}

function checkPgTools(add) {
    let dump = toolVersion('pg_dump', ['--version']);
    let restore = toolVersion('pg_restore', ['--version']);
    let source = dump && restore ? 'native' : null;

    if (!source && process.platform === 'win32') {
        dump = dump || toolVersion('wsl', ['-d', 'Ubuntu', '--', 'pg_dump', '--version']);
        restore = restore || toolVersion('wsl', ['-d', 'Ubuntu', '--', 'pg_restore', '--version']);
        source = dump && restore ? 'WSL fallback' : null;
    }

    if (!dump) {
        add(FAIL, 'pg tooling', 'pg_dump not found — backups cannot run on this host');
    } else if (!restore) {
        add(WARN, 'pg tooling', `${dump}; pg_restore missing so read-back verification is skipped`);
    } else {
        add(PASS, 'pg tooling', `${dump} / ${restore} (${source})`);
    }
}

function checkBackup(add) {
    const directory = config.backup.dir;
    const probe = path.join(directory, `.preflight-${crypto.randomBytes(6).toString('hex')}`);
    try {
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(probe, 'ok');
        fs.unlinkSync(probe);
        add(PASS, 'backup directory', `writable: ${directory}`);
    } catch (err) {
        add(FAIL, 'backup directory', `not writable (${directory}): ${err.code || err.message}`);
    }

    if (config.backup.uploadCommand) {
        add(PASS, 'off-box backups', 'BACKUP_UPLOAD_COMMAND is configured');
    } else {
        add(WARN, 'off-box backups', 'BACKUP_UPLOAD_COMMAND is unset — dumps stay on this host only');
    }
}

function checkOpsToken(add) {
    const token = config.ops.healthToken;
    if (!token) {
        add(WARN, 'ops token', 'OPS_HEALTH_TOKEN unset — /health/attention and /metrics return 404');
    } else if (token.length < 32) {
        add(WARN, 'ops token', 'OPS_HEALTH_TOKEN is shorter than 32 characters');
    } else {
        add(PASS, 'ops token', 'OPS_HEALTH_TOKEN is configured (value not printed)');
    }
}

function checkTrustedIps(add) {
    let isValidEntry;
    try {
        ({ isValidEntry } = require('../middleware/verifyMpesaSource'));
    } catch (_err) {
        add(SKIP, 'trusted IPs', 'could not load the M-Pesa source-IP validator');
        return;
    }

    const groups = [
        ['MPESA_TRUSTED_IPS', config.mpesaTrustedIps],
        ['MPESA_C2B_TRUSTED_IPS', config.c2bTrustedIps],
    ];

    for (const [name, entries] of groups) {
        if (!entries.length) {
            add(WARN, name, 'empty — callbacks are rejected (503) in production until Safaricom ranges are set');
            continue;
        }
        const invalid = entries.filter((entry) => !isValidEntry(entry));
        if (invalid.length) {
            add(WARN, name, `${entries.length - invalid.length} valid, ${invalid.length} malformed entr${invalid.length === 1 ? 'y' : 'ies'} ignored`);
        } else {
            add(PASS, name, `${entries.length} valid entr${entries.length === 1 ? 'y' : 'ies'}`);
        }
    }
}

function paymentEnvironmentFinding({ nodeEnv, actual, expected }) {
    const declared = String(expected || '').trim();
    if (declared) {
        return actual === declared
            ? { status: PASS, detail: actual }
            : { status: FAIL, detail: `MPESA_ENVIRONMENT is ${actual} but EXPECTED_MPESA_ENVIRONMENT is ${declared}` };
    }
    if (nodeEnv === 'production' && actual !== 'production') {
        return { status: WARN, detail: 'NODE_ENV=production but MPESA_ENVIRONMENT is not production (set EXPECTED_MPESA_ENVIRONMENT=sandbox on staging)' };
    }
    if (nodeEnv !== 'production' && actual === 'production') {
        return { status: WARN, detail: 'MPESA_ENVIRONMENT=production outside a production NODE_ENV — real money will move' };
    }
    return { status: PASS, detail: actual };
}

function checkPayments(add) {
    const environment = paymentEnvironmentFinding({
        nodeEnv: config.env,
        actual: config.mpesa.environment,
        expected: process.env.EXPECTED_MPESA_ENVIRONMENT,
    });
    add(environment.status, 'M-Pesa environment', environment.detail);

    if (!config.mpesa.consumerKey || !config.mpesa.shortcode) {
        add(WARN, 'M-Pesa config', 'consumer key/shortcode unset — payment initiation is disabled');
        return;
    }
    if (!config.mpesa.callbackUrl) {
        add(WARN, 'M-Pesa callback', 'MPESA_CALLBACK_URL unset');
    } else if (config.mpesa.environment === 'production' && !config.mpesa.callbackUrl.startsWith('https://')) {
        add(FAIL, 'M-Pesa callback', 'production callback URL must use https://');
    } else {
        add(PASS, 'M-Pesa callback', `${config.mpesa.environment}: ${config.mpesa.callbackUrl}`);
    }
}

function checkTimeouts(add) {
    const findings = timeoutFindings(config.server);
    if (findings.length) add(WARN, 'HTTP timeouts', findings.join('; '));
    else add(PASS, 'HTTP timeouts', `request ${config.server.requestTimeoutMs}ms, headers ${config.server.headersTimeoutMs}ms, keep-alive ${config.server.keepAliveTimeoutMs}ms, grace ${config.server.shutdownGraceMs}ms`);
}

function checkEncryptionKey(add) {
    const key = config.security.voucherEncryptionKey;
    if (/^[0-9a-f]{64}$/i.test(key)) add(PASS, 'voucher key', '64 hex characters');
    else add(FAIL, 'voucher key', 'VOUCHER_ENCRYPTION_KEY must be exactly 64 hex characters');
}

function checkWorkers(add) {
    const topology = workerTopology(process.env.RUN_WORKERS_EMBEDDED);
    add(PASS, 'worker topology', topology.detail);
}

async function migrationState(client, target) {
    const migrations = require('../db/migrations');
    const files = migrations.listMigrations(target.directory);
    if (!files.length) return { label: target.label, pending: [], drift: [] };

    const ledger = `${target.schema}.${target.ledger}`;
    const exists = await client.query('SELECT to_regclass($1) AS ledger', [ledger]);
    let applied = new Map();
    if (exists.rows[0].ledger) {
        const rows = await client.query(
            `SELECT version, checksum FROM "${target.schema}"."${target.ledger}"`
        );
        applied = new Map(rows.rows.map((row) => [row.version, row.checksum]));
    }

    return {
        label: target.label,
        pending: files.filter((file) => !applied.has(file.version)).map((file) => file.version),
        drift: files
            .filter((file) => applied.has(file.version) && applied.get(file.version) !== file.checksum)
            .map((file) => file.version),
    };
}

async function checkDatabase(add) {
    const db = require('../db');
    const closePool = async () => {
        // Use the pool directly: db.closeDatabase() logs to stdout, which would
        // corrupt `--json` output.
        try { await db.getPool().end(); } catch (_err) { /* pool was never opened */ }
    };
    const health = await db.healthCheck();
    if (!health.healthy) {
        add(FAIL, 'database', `cannot reach ${config.db.host}:${config.db.port}/${config.db.database} (${health.error || 'unknown error'})`);
        add(SKIP, 'migrations', 'database unreachable');
        await closePool();
        return;
    }

    const migrations = require('../db/migrations');
    let version = 'unknown';
    try {
        const pool = db.getPool();
        const server = await pool.query('SHOW server_version');
        version = server.rows[0].server_version;

        const tenants = await pool.query('SELECT to_regclass(\'platform.tenants\') AS registry');
        const targets = [
            { label: 'public', schema: 'public', ledger: migrations.TENANT_LEDGER, directory: migrations.TENANT_DIR },
        ];

        if (tenants.rows[0].registry) {
            targets.push({
                label: 'platform',
                schema: 'platform',
                ledger: 'schema_migrations',
                directory: migrations.PLATFORM_DIR,
            });
            const rows = await pool.query(
                "SELECT schema_name FROM platform.tenants WHERE schema_name <> 'public' ORDER BY schema_name"
            );
            for (const row of rows.rows) {
                if (!/^isp_[a-f0-9]{32}$/.test(row.schema_name)) continue;
                targets.push({
                    label: row.schema_name,
                    schema: row.schema_name,
                    ledger: migrations.TENANT_LEDGER,
                    directory: migrations.TENANT_DIR,
                });
            }
        }

        const states = [];
        for (const target of targets) states.push(await migrationState(pool, target));

        const pending = states.flatMap((state) => state.pending.map((version) => `${state.label}:${version}`));
        const drift = states.flatMap((state) => state.drift.map((version) => `${state.label}:${version}`));

        add(PASS, 'database', `PostgreSQL ${version} at ${config.db.host}:${config.db.port}/${config.db.database} (${health.latencyMs} ms)`);

        if (drift.length) {
            add(FAIL, 'migrations', `applied files changed after apply: ${drift.join(', ')}`);
        } else if (pending.length) {
            add(WARN, 'migrations', `${pending.length} pending: ${pending.join(', ')} — run npm run db:migrate`);
        } else {
            add(PASS, 'migrations', `${states.length} schema(s) up to date`);
        }

        if (!tenants.rows[0].registry) add(WARN, 'tenancy', 'platform.tenants missing — TENANCY_ENABLED is probably false');
    } catch (err) {
        add(FAIL, 'database', `connected but checks failed: ${err.code || err.message}`);
        add(SKIP, 'migrations', 'database checks failed');
    } finally {
        await closePool();
    }
}

async function collect() {
    const checks = [];
    const add = (status, name, detail) => checks.push({ status, name, detail });

    add(PASS, 'environment', `${config.env} (node ${process.version}, ${process.platform})`);
    await checkDatabase(add);
    checkPgTools(add);
    checkBackup(add);
    checkOpsToken(add);
    checkTrustedIps(add);
    checkPayments(add);
    checkEncryptionKey(add);
    checkTimeouts(add);
    checkWorkers(add);

    return {
        application: 'hotspot-billing',
        env: config.env,
        generatedAt: new Date().toISOString(),
        checks,
        summary: summarize(checks),
    };
}

function printReport(report) {
    console.log(`hotspot-billing preflight (${report.env}, ${report.generatedAt})`);
    console.log('');
    for (const check of report.checks) {
        console.log(`[${check.status}] ${check.name.padEnd(22)} ${check.detail}`);
    }
    const { counts } = report.summary;
    console.log('');
    console.log(`Summary: ${counts.pass} passed, ${counts.warn} warnings, ${counts.fail} failed, ${counts.skip} skipped`);
    if (counts.fail) console.log('Result: NOT READY — resolve the FAIL items above.');
    else if (counts.warn) console.log('Result: ready with warnings.');
    else console.log('Result: ready.');
}

async function main(argv = process.argv.slice(2)) {
    if (argv.includes('--help') || argv.includes('-h')) {
        console.log('Usage: node scripts/preflight.js [--json] [--strict]');
        return 0;
    }

    const report = await collect();
    if (argv.includes('--json')) {
        console.log(JSON.stringify(report, null, 2));
    } else {
        printReport(report);
    }

    if (report.summary.counts.fail > 0) return 1;
    if (argv.includes('--strict') && report.summary.counts.warn > 0) return 1;
    return 0;
}

module.exports = {
    main,
    collect,
    summarize,
    timeoutFindings,
    workerTopology,
    paymentEnvironmentFinding,
};

if (require.main === module) {
    main()
        .then((code) => { process.exitCode = code; })
        .catch((err) => {
            console.error(`[FAIL] preflight crashed: ${err.message}`);
            process.exitCode = 2;
        });
}
