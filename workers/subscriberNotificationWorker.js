'use strict';

// Delivers queued subscriber invoice and reminder SMS. This worker is separate
// from payment and router reconciliation: a provider failure only marks the
// message FAILED, it never changes an invoice, receipt or access decision.
const { initializeDatabase } = require('../db');
const { forEachTenant } = require('../services/tenantWorkers');
const { runPass } = require('../services/subscriberNotifications');
const logger = require('../utils/logger');

const PASS_INTERVAL_MS = 30 * 1000;

async function run() {
    let sent = 0;
    await forEachTenant(async () => {
        const result = await runPass();
        sent += result.sent;
    });
    if (sent) logger.info({ sent }, '[SUBSCRIBER MESSAGES] Delivered queued SMS');
    return sent;
}

function startSubscriberNotificationWorker() {
    let running = false;
    const tick = async () => {
        if (running) return;
        running = true;
        try {
            await run();
        } catch (err) {
            logger.error({ err }, '[SUBSCRIBER MESSAGES] Worker pass failed');
        } finally {
            running = false;
        }
    };
    tick();
    return setInterval(tick, PASS_INTERVAL_MS);
}

if (require.main === module) {
    initializeDatabase()
        .then(startSubscriberNotificationWorker)
        .catch((err) => { logger.error({ err }, '[SUBSCRIBER MESSAGES] Worker startup failed'); process.exit(1); });
    process.on('SIGINT', () => process.exit(0));
    process.on('SIGTERM', () => process.exit(0));
}

module.exports = { run, startSubscriberNotificationWorker };
