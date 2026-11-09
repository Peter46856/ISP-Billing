'use strict';
const path = require('path');
const { spawnSync } = require('child_process');
const config = require('../config/env').db;
if (process.platform !== 'win32') throw new Error('This helper is for Windows with Ubuntu WSL.');
const script = path.resolve(__dirname, 'local-db-wsl.py').replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_match, drive) => '/mnt/' + drive.toLowerCase());
const result = spawnSync('wsl', ['-d', 'Ubuntu', '-u', 'root', '--', 'python3', script], {
    input: JSON.stringify({ host: config.host, port: config.port, user: config.user, password: config.password, database: config.database }),
    encoding: 'utf8',
    stdio: ['pipe', 'inherit', 'inherit'],
});
if (result.error) { console.error('Unable to launch WSL:', result.error.code); process.exitCode = 1; }
else process.exitCode = result.status === null ? 1 : result.status;
