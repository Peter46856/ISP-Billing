'use strict';

// Deliberately isolated from router/payment reconciliation. This worker only
// rolls monthly software-subscription periods and issues their platform
// invoices; it never contacts a tenant router or subscriber payment gateway.
const { initializeDatabase } = require('../db');
const { runPlatformBillingPass } = require('../services/platformBilling');
const logger = require('../utils/logger');

async function run() {
    const issued = await runPlatformBillingPass();
    if (issued) logger.info({ issued }, '[PLATFORM BILLING] Issued monthly ISP invoices');
}
function startPlatformBillingWorker() {
    run().catch(err => logger.error({ err }, '[PLATFORM BILLING] Initial pass failed'));
    return setInterval(() => run().catch(err => logger.error({ err }, '[PLATFORM BILLING] Pass failed')), 60 * 60 * 1000);
}
if (require.main === module) {
    initializeDatabase().then(startPlatformBillingWorker).catch(err => { logger.error({ err }, '[PLATFORM BILLING] Worker startup failed'); process.exit(1); });
    process.on('SIGINT', () => process.exit(0));
    process.on('SIGTERM', () => process.exit(0));
}
module.exports = { run, startPlatformBillingWorker };
