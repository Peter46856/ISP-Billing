'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const config = require('../config/env');

const output = process.argv[2];
if (!output) {
    console.error('Usage: npm run db:backup -- <output.dump>');
    console.error('Example: npm run db:backup -- %USERPROFILE%\\hotspot-backups\\hotspot_billing.dump');
    process.exit(1);
}

const destination = path.resolve(output);
fs.mkdirSync(path.dirname(destination), { recursive: true });

const dumpArgs = [
    '-h', config.db.host === 'localhost' ? '127.0.0.1' : config.db.host,
    '-p', String(config.db.port),
    '-U', config.db.user,
    '-d', config.db.database,
    '-Fc',
];

function runDump(command, args, file) {
    return new Promise((resolve) => {
        const child = spawn(command, args.concat(['-f', file]), {
            env: { ...process.env, PGPASSWORD: config.db.password, WSLENV: [process.env.WSLENV, 'PGPASSWORD'].filter(Boolean).join(':') },
            stdio: ['ignore', 'inherit', 'inherit'],
        });
        child.on('error', (err) => resolve({ code: err.code === 'ENOENT' ? 'ENOENT' : 1, error: err }));
        child.on('exit', (code) => resolve({ code: code || 0 }));
    });
}

function windowsPathToWsl(filePath) {
    const match = /^([A-Za-z]):[\\/](.*)$/.exec(filePath);
    if (!match) throw new Error('Backup path must be a Windows drive path when using the Ubuntu pg_dump.');
    return '/mnt/' + match[1].toLowerCase() + '/' + match[2].replace(/\\/g, '/');
}

async function main() {
    const local = await runDump('pg_dump', dumpArgs, destination);
    if (local.code === 0) {
        console.log('Database backup written to ' + destination);
        return;
    }
    if (local.code !== 'ENOENT') {
        process.exitCode = local.code;
        return;
    }
    const wsl = await runDump('wsl', ['-d', 'Ubuntu', '--', 'pg_dump'].concat(dumpArgs), windowsPathToWsl(destination));
    if (wsl.code !== 0) {
        console.error(wsl.error ? wsl.error.message : 'Ubuntu pg_dump failed.');
        process.exitCode = wsl.code === 'ENOENT' ? 1 : wsl.code;
        return;
    }
    console.log('Database backup written to ' + destination);
}

main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
});
