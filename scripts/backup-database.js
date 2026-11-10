'use strict';

/**
 * scripts/backup-database.js
 *
 * Creates a compressed PostgreSQL dump, verifies it can be read, writes a
 * SHA-256 sidecar, prunes old backups, and optionally uploads off-box.
 *
 *   npm run db:backup
 *   npm run db:backup -- D:\backups\manual.dump
 *
 * Environment:
 *   BACKUP_DIR             default ./backups
 *   BACKUP_RETENTION_DAYS  default 14 (0 disables pruning)
 *   BACKUP_UPLOAD_COMMAND  optional, e.g. rclone copy "{file}" remote:hotspot
 *
 * On Windows the script falls back to `wsl -d Ubuntu -- pg_dump` when pg_dump
 * is not installed natively. Postgres client tools must be available for
 * verification to be meaningful; if pg_restore is missing the dump is still
 * kept and a warning is printed.
 */

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('../config/env');

function stamp() {
    const now = new Date();
    const pad = (value) => String(value).padStart(2, '0');
    return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function defaultFilename() {
    return `hotspot_billing-${stamp()}.dump`;
}

// An explicit argument is either a full file path or a directory (trailing
// separator or an existing directory). Directory arguments keep the timestamped
// filename, which lets the systemd unit pin BACKUP_DIR independently of .env.
function resolveDestination(arg) {
    if (!arg) return path.join(config.backup.dir, defaultFilename());
    const resolved = path.resolve(arg);
    const isDirectory = /[\\/]$/.test(arg)
        || (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory());
    return isDirectory ? path.join(resolved, defaultFilename()) : resolved;
}

const destination = resolveDestination(process.argv[2]);
fs.mkdirSync(path.dirname(destination), { recursive: true });

const dumpArgs = [
    '-h', config.db.host === 'localhost' ? '127.0.0.1' : config.db.host,
    '-p', String(config.db.port),
    '-U', config.db.user,
    '-d', config.db.database,
    '-Fc',
];

function run(command, args) {
    return new Promise((resolve) => {
        const child = spawn(command, args, {
            env: {
                ...process.env,
                PGPASSWORD: config.db.password,
                WSLENV: [process.env.WSLENV, 'PGPASSWORD'].filter(Boolean).join(':'),
            },
            stdio: ['ignore', 'inherit', 'inherit'],
        });
        child.on('error', (err) => resolve({ code: err.code === 'ENOENT' ? 'ENOENT' : 1, error: err }));
        child.on('exit', (code) => resolve({ code: code || 0 }));
    });
}

function runShell(command) {
    return new Promise((resolve) => {
        const child = spawn(command, { shell: true, stdio: 'inherit' });
        child.on('error', (err) => resolve({ code: 1, error: err }));
        child.on('exit', (code) => resolve({ code: code || 0 }));
    });
}

function windowsPathToWsl(filePath) {
    const match = /^([A-Za-z]):[\\/](.*)$/.exec(filePath);
    if (!match) throw new Error('WSL fallback requires a Windows drive path for the backup file.');
    return '/mnt/' + match[1].toLowerCase() + '/' + match[2].replace(/\\/g, '/');
}

async function dumpTo(file) {
    const local = await run('pg_dump', dumpArgs.concat(['-f', file]));
    if (local.code === 0) return { code: 0, tool: 'pg_dump' };
    if (local.code !== 'ENOENT') return local;
    if (process.platform !== 'win32') return { code: 1, error: new Error('pg_dump not found and no WSL fallback on this platform.') };

    const wsl = await run('wsl', ['-d', 'Ubuntu', '--', 'pg_dump'].concat(dumpArgs, ['-f', windowsPathToWsl(file)]));
    return { ...wsl, tool: 'wsl pg_dump' };
}

async function verifyDump(file) {
    const local = await run('pg_restore', ['-l', file]);
    if (local.code === 0) return true;
    if (local.code !== 'ENOENT') return false;
    if (process.platform !== 'win32') return null;

    const wsl = await run('wsl', ['-d', 'Ubuntu', '--', 'pg_restore', '-l', windowsPathToWsl(file)]);
    if (wsl.code === 0) return true;
    if (wsl.code === 'ENOENT') return null;
    return false;
}

function sha256(file) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(file);
        stream.on('error', reject);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('end', () => resolve(hash.digest('hex')));
    });
}

function pruneOldBackups(directory) {
    const days = config.backup.retentionDays;
    if (!days || days <= 0) return [];
    if (!fs.existsSync(directory)) return [];
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    const removed = [];
    for (const name of fs.readdirSync(directory)) {
        if (!/^hotspot_billing-.*\.dump(\.sha256)?$/.test(name)) continue;
        const file = path.join(directory, name);
        try {
            if (fs.statSync(file).mtimeMs < cutoff) {
                fs.unlinkSync(file);
                removed.push(name);
            }
        } catch (_err) {
            // A file that disappears between readdir and unlink is fine.
        }
    }
    return removed;
}

async function main() {
    const dump = await dumpTo(destination);
    if (dump.code !== 0) {
        console.error(dump.error ? dump.error.message : `Database backup failed (${dump.code}).`);
        process.exitCode = dump.code === 'ENOENT' ? 1 : dump.code;
        return;
    }
    console.log(`[BACKUP] Dump written to ${destination} (${dump.tool}).`);

    const verified = await verifyDump(destination);
    if (verified === false) {
        console.error('[BACKUP] pg_restore could not read the dump. Keeping it for inspection.');
        process.exitCode = 1;
        return;
    }
    if (verified === null) {
        console.warn('[BACKUP] pg_restore is not available; skipping read-back verification.');
    } else {
        console.log('[BACKUP] Read-back verification succeeded.');
    }

    const digest = await sha256(destination);
    fs.writeFileSync(`${destination}.sha256`, `${digest}  ${path.basename(destination)}\n`);
    console.log(`[BACKUP] SHA-256 ${digest}`);

    if (config.backup.uploadCommand) {
        const command = config.backup.uploadCommand
            .replace(/\{file\}/g, destination)
            .replace(/\{sha256\}/g, `${destination}.sha256`);
        console.log(`[BACKUP] Uploading off-box: ${command}`);
        const upload = await runShell(command);
        if (upload.code !== 0) {
            console.error('[BACKUP] Off-box upload failed. The local dump is still present.');
            process.exitCode = upload.code;
            return;
        }
        console.log('[BACKUP] Off-box upload succeeded.');
    } else {
        console.warn('[BACKUP] BACKUP_UPLOAD_COMMAND is not set — this backup exists on this machine only.');
    }

    const removed = pruneOldBackups(path.dirname(destination));
    if (removed.length) console.log(`[BACKUP] Pruned ${removed.length} backup(s) older than ${config.backup.retentionDays} day(s).`);
}

main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
});
