'use strict';
const config=require('../config/env');
const db=require('../db');
async function main(){
    if(!['localhost','127.0.0.1'].includes(config.db.host)||config.db.port!==5433||config.db.database!=='hotspot_billing'||process.env.TENANCY_ENABLED!=='true') throw new Error('This setup command is restricted to the configured local multi-ISP installation.');
    await db.initializeDatabase();
    const invitation=await require('../services/accountInvitations').ownerSetupInvitation();
    console.log('Open this private one-time link to choose YOUR owner username and password:');
    console.log('http://127.0.0.1:'+config.server.port+'/activate/#'+invitation.invitation_token);
    console.log('Expires in 30 minutes. Keep this link private. No credentials were written to code or .env.');
}
main().catch(err=>{console.error(err.message);process.exitCode=1;}).finally(db.closeDatabase);
