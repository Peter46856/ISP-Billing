'use strict';
const { withTransaction } = require('../db');
const logger = require('../utils/logger');
const { processMpesaEvent, processAggregatorEvent } = require('../controllers/webhookController');

async function runPaymentEventPass() {
    if (require('../utils/tenantContext').enabled() && !require('../utils/tenantContext').currentTenant()) {
        return require('../services/tenantWorkers').forEachTenant(runPaymentEventPass);
    }
    // Hold the row lock through processing. A crash releases the lock and leaves
    // the event pending. Settlement itself is idempotent if its commit preceded the crash.
    return withTransaction(async client => {
        const result = await client.query(`SELECT * FROM payment_events
            WHERE status = 'PENDING' AND next_attempt_at <= NOW()
            ORDER BY next_attempt_at, created_at LIMIT 1 FOR UPDATE SKIP LOCKED`);
        if (!result.rowCount) return;
        const event = result.rows[0];
        let code = 200;
        let body;
        const response = { status(value) { code = value; return this; }, json(value) { body = value; return this; } };
        try {
            const handler = event.provider === 'MPESA_DARAJA' ? processMpesaEvent : processAggregatorEvent;
            await handler({ body: event.payload }, response);
        } catch (err) {
            code = 500;
            body = { error: err.message };
        }
        const attempts = event.attempts + 1;
        const status = code < 400 ? 'PROCESSED' : (code < 500 || attempts >= 8 ? 'REVIEW' : 'PENDING');
        await client.query(`UPDATE payment_events SET status = $1, attempts = $2,
            last_error = $3, next_attempt_at = NOW() + interval '30 seconds',
            processed_at = CASE WHEN $1 = 'PROCESSED' THEN NOW() ELSE NULL END WHERE id = $4`,
        [status, attempts, code >= 400 ? JSON.stringify(body) : null, event.id]);
    });
}
function startPaymentEventWorker() {
    let running = false;
    const tick = async () => {
        if (running) return;
        running = true;
        try {
            for (let i = 0; i < 20; i += 1) await runPaymentEventPass();
        } catch (err) {
            logger.error({ err }, '[PAYMENT INBOX] Worker pass failed');
        } finally { running = false; }
    };
    tick();
    return setInterval(tick, 5000);
}
if (require.main === module) require('../db').initializeDatabase().then(startPaymentEventWorker).catch(() => { logger.error('Worker database initialization failed.'); process.exit(1); });
module.exports = { runPaymentEventPass, startPaymentEventWorker };
