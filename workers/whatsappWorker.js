'use strict';
const { initializeDatabase }=require('../db');const { dispatchOne }=require('../services/whatsappCloud');const logger=require('../utils/logger');
async function run(){for(let i=0;i<20;i+=1){const result=await dispatchOne();if(!result.sent)break;}}
function startWhatsAppWorker(){run().catch(err=>logger.error({err},'[WHATSAPP] Initial pass failed'));return setInterval(()=>run().catch(err=>logger.error({err},'[WHATSAPP] Pass failed')),30000);}
if(require.main===module){initializeDatabase().then(startWhatsAppWorker).catch(err=>{logger.error({err},'[WHATSAPP] Worker startup failed');process.exit(1);});process.on('SIGINT',()=>process.exit(0));process.on('SIGTERM',()=>process.exit(0));}
module.exports={run,startWhatsAppWorker};
