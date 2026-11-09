'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const config = require('../config/env');
async function main() {
    if (process.platform !== 'win32' || !['localhost','127.0.0.1'].includes(config.db.host) || config.db.port !== 5433 || config.db.database !== 'hotspot_billing') throw new Error('This helper only enables the documented Windows/WSL local project database.');
    const start = spawnSync(process.execPath, [path.join(__dirname,'start-local-db.js')], { stdio:'inherit' });
    if (start.error || start.status !== 0) throw new Error('Local database startup failed.');
    const script = path.join(__dirname,'local-db-backup.py').replace(/\\/g,'/').replace(/^([A-Za-z]):/,(_match,drive)=>'/mnt/'+drive.toLowerCase());
    const backup = spawnSync('wsl',['-d','Ubuntu','-u','root','--','python3',script],{stdio:'inherit'});
    if (backup.error || backup.status !== 0) throw new Error('Backup failed; platform mode was not enabled.');
    process.env.TENANCY_ENABLED = 'true';
    const db = require('../db');
    try {
        await db.initializeDatabase();
        const envPath = path.resolve(process.cwd(),'.env');
        let env = fs.readFileSync(envPath,'utf8');
        env = /^TENANCY_ENABLED=.*$/m.test(env) ? env.replace(/^TENANCY_ENABLED=.*$/m,'TENANCY_ENABLED=true') : env + '\nTENANCY_ENABLED=true\n';
        fs.writeFileSync(envPath + '.platform.tmp',env,{mode:0o600});
        fs.renameSync(envPath + '.platform.tmp',envPath);
        console.log('Platform accounts enabled. Existing data remains in ISP default. Run npm run setup:owner to choose owner credentials.');
        console.log('Restart the app. Owner portal: /platform/ ; ISP portal: /admin/');
    } finally { await db.closeDatabase(); }
}
main().catch(err=>{ console.error('[PLATFORM SETUP]',err.message); process.exitCode=1; });
