'use strict';

const config = require('../config/env');
const logger = require('../utils/logger');
const { listPayments } = require('../services/paybillQueue');

async function list(req, res) {
    try {
        return res.json(await listPayments(req.query, config.ops.paybillReviewStaleMinutes));
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        logger.error({ err }, '[PAYBILL] Queue query failed');
        return res.status(503).json({ error: 'Could not load PayBill payments.' });
    }
}

module.exports = { list };
