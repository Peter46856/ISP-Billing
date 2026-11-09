'use strict';
const { initializeDatabase } = require('../db');
const { dispatchOne } = require('../services/africasTalkingSms');
const logger = require('../utils/logger');
async function run() { for (let i=0;i<20;i+=1) { const result=await dispatchOne(); if (!result.sent) break; } }
function startNotificationWorker() { run().catch(err=>logger.error({err},'[NOTIFICATIONS] Initial pass failed')); return setInterval(()=>run().catch(err=>logger.error({err},'[NOTIFICATIONS] Pass failed')),30000); }
if(require.main===module){initializeDatabase().then(startNotificationWorker).catch(err=>{logger.error({err},'[NOTIFICATIONS] Worker startup failed');process.exit(1);});process.on('SIGINT',()=>process.exit(0));process.on('SIGTERM',()=>process.exit(0));}
module.exports={run,startNotificationWorker};
