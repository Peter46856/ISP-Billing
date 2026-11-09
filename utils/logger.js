'use strict';

/**
 * utils/logger.js
 * Structured JSON logging (pino) for production log aggregation, plus a
 * pretty-printed dev mode. Replaces scattered console.log calls with a
 * consistent, level-aware, machine-parseable log stream — required for
 * any real monitoring/alerting setup downstream (e.g. shipping to
 * Loki/ELK/CloudWatch from journald).
 */

const pino = require('pino');
const config = require('../config/env');

const logger = pino({
    level: config.isProduction ? 'info' : 'debug',
    transport: (config.isProduction || process.env.NODE_ENV === 'test')
        ? undefined
        : {
              target: 'pino-pretty',
              options: { colorize: true, translateTime: 'SYS:standard', ignore: 'pid,hostname' },
          },
    redact: {
        // Never let secrets or plaintext voucher passwords leak into logs,
        // even if a caller accidentally logs a full object containing them.
        paths: [
            'req.headers.authorization',
            '*.password',
            '*.credentials_json',
            '*.consumer_secret',
            '*.passkey',
            '*.jwtSecret',
        ],
        censor: '[REDACTED]',
    },
});

module.exports = logger;
