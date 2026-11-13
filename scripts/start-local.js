'use strict';
const path = require('path');
const { spawnSync } = require('child_process');

// Set these before loading config/env: it snapshots process.env at require
// time, and the local helper must bind to loopback and keep workers off.
process.env.HOST = '127.0.0.1';
process.env.RUN_WORKERS_EMBEDDED = 'false';

const config = require('../config/env');
const { inspectLocalServer } = require('./local-server-status');
async function main() {
    const result=spawnSync(process.execPath,[path.join(__dirname,'start-local-db.js')],{stdio:'inherit'});
    if(result.error||result.status!==0) throw new Error('Database startup failed; the app was not started.');
    const status=await inspectLocalServer(config.server.port);
    if(status.listening) {
        if(!status.project) throw new Error('Port '+config.server.port+' is occupied by another server or an older app instance. Stop that instance or choose a different PORT; no process was stopped.');
        console.log('[LOCAL] Hotspot Billing is already running'+(status.healthy?' and healthy.':', but its health check needs attention.'));
        console.log('[LOCAL] Owner portal: http://127.0.0.1:'+config.server.port+'/platform/');
        console.log('[LOCAL] ISP admin: http://127.0.0.1:'+config.server.port+'/admin/');
        if(!status.healthy)process.exitCode=1;
        return;
    }
    require('../server');
}
main().catch(err=>{console.error('[LOCAL] '+err.message);process.exitCode=1;});
