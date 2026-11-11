'use strict';

const logger = require('../utils/logger');

/**
 * Applies a confirmed payment to invoices and access immediately instead of
 * waiting for the next reconciliation pass. Failures are logged, not thrown:
 * the money and receipt are already committed, and the 30-second
 * reconciliation worker remains the retry path.
 */
async function reactToServicePayment(serviceId) {
    if (!serviceId) return;
    try {
        await require('./c2bPayments').allocateServiceFunds(serviceId);
        await require('./serviceBilling').reconcileAccess(serviceId);
    } catch (err) {
        logger.warn({ service_id: serviceId, code: err.code || 'ACCESS_REACTION' },
            'Immediate payment access reaction failed; the reconciliation worker will retry.');
    }
}

module.exports = { reactToServicePayment };
