'use strict';

/**
 * server.js
 *
 * NOTE ON THE PREVIOUSLY BROKEN PATH: this project's database module
 * lives at ./db/index.js and is required everywhere — including here —
 * as `require('./db')`. There is no `database/` directory in this
 * project; if you see a stray reference to `require('../database')`
 * anywhere in older code you're merging in, change it to `require('../db')`.
 */

const express = require('express');
const path = require('path');
const helmet = require('helmet');
const cors = require('cors');
const compression = require('compression');
const pinoHttp = require('pino-http');

const config = require('./config/env');
const logger = require('./utils/logger');
const { initializeDatabase, closeDatabase } = require('./db');
const { httpMetrics } = require('./middleware/httpMetrics');
const { startPaymentEventWorker } = require('./workers/paymentEventWorker');
const { startExpiryWorker } = require('./workers/expiryWorker');
const { startReconciliationWorker } = require('./workers/reconciliationWorker');
const { startPlatformBillingWorker } = require('./workers/platformBillingWorker');
const { startNotificationWorker } = require('./workers/notificationWorker');
const { startWhatsAppWorker } = require('./workers/whatsappWorker');
const { startRetentionWorker } = require('./workers/retentionWorker');

const webhookRoutes = require('./routes/webhookRoutes');
const publicRoutes = require('./routes/publicRoutes');
const adminRoutes = require('./routes/adminRoutes');
const { getHealth, getAttention, getMetrics } = require('./controllers/healthController');

const app = express();

// Required for req.ip to reflect the real client IP when behind Cloudflare
// Tunnel / Nginx (see middleware/verifyMpesaSource.js and rate limiting).
if (config.server.trustProxy) {
    app.set('trust proxy', 1);
}


app.use(
    helmet({
        contentSecurityPolicy: {
            directives: {
                ...helmet.contentSecurityPolicy.getDefaultDirectives(),
                'script-src': ["'self'", "'unsafe-inline'"],
            },
        },
    })
);
app.use(compression());
app.use(
    cors({
        origin: config.cors.allowedOrigins.length > 0 ? config.cors.allowedOrigins : false,
        methods: ['GET', 'POST', 'PUT', 'PATCH'],
    })
);

// Structured request logging (replaces scattered console.log calls with
// a consistent, queryable log line per request — required for any real
// monitoring setup).
app.use(
    pinoHttp({
        logger,
        redact: ['req.headers.authorization'],
        autoLogging: {
            ignore: (req) => req.url === '/health',
        },
    })
);

// Capture raw body for aggregator HMAC verification while still parsing JSON.
app.use(
    express.json({
        limit: '256kb',
        verify: (req, _res, buf) => {
            req.rawBody = buf;
        },
    })
);

app.get('/health/attention', getAttention);
app.get('/health', getHealth);
app.get('/metrics', getMetrics);
app.use(httpMetrics);
app.use('/api/accounts', require('./routes/accountRoutes'));
app.use('/api/platform', require('./routes/platformRoutes'));
app.use('/internal/radius/:tenantSlug', require('./routes/radiusRoutes'));
app.use('/internal/radius', require('./routes/radiusRoutes'));
app.use('/webhooks/platform', require('./routes/platformWebhookRoutes'));
app.use('/webhooks/:tenantSlug', webhookRoutes);
app.use('/webhooks', webhookRoutes);
app.use('/api/subscriber', require('./routes/subscriberPortalRoutes'));
app.use('/api', publicRoutes);
app.use('/api/admin', adminRoutes);

app.use(['/admin', '/platform', '/activate'], (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

// Serve the captive portal login.html and administrator workspace.
app.use(express.static(path.join(__dirname, 'public')));

// 404 handler
app.use((req, res) => {
    res.status(404).json({ error: 'Not found.' });
});

// Centralized error boundary.
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    logger.error({ err }, '[UNHANDLED ERROR]');
    if (res.headersSent) return next(err);
    res.status(500).json({ error: 'Internal server error.' });
});

let paymentEventWorkerHandle = null;
let expiryWorkerHandle = null;
let reconciliationWorkerHandle = null;
let platformBillingWorkerHandle = null;
let notificationWorkerHandle = null;
let whatsappWorkerHandle = null;
let retentionWorkerHandle = null;

async function bootstrap() {
    try {
        await initializeDatabase();

        const server = app.listen(config.server.port, config.server.host, () => {
            logger.info(`[SERVER] Listening on ${config.server.host}:${config.server.port} (${config.env})`);
        });

        // Embedded worker mode: for a small single-box deployment it is
        // simplest to run both background workers inside this same
        // process. For higher-availability setups, run
        // workers/expiryWorker.js and workers/reconciliationWorker.js as
        // separate systemd/NSSM services instead and set
        // RUN_WORKERS_EMBEDDED=false.
        if (process.env.RUN_WORKERS_EMBEDDED !== 'false') {
            paymentEventWorkerHandle = startPaymentEventWorker();
            expiryWorkerHandle = startExpiryWorker();
            reconciliationWorkerHandle = startReconciliationWorker();
            platformBillingWorkerHandle = startPlatformBillingWorker();
            notificationWorkerHandle = startNotificationWorker();
            whatsappWorkerHandle = startWhatsAppWorker();
            retentionWorkerHandle = startRetentionWorker();
        } else {
            logger.info('[SERVER] RUN_WORKERS_EMBEDDED=false — expecting workers to run as separate processes.');
        }

        const shutdown = async (signal) => {
            logger.info(`[SERVER] Received ${signal}. Shutting down gracefully...`);

            if (paymentEventWorkerHandle) clearInterval(paymentEventWorkerHandle);
            if (expiryWorkerHandle) clearInterval(expiryWorkerHandle);
            if (reconciliationWorkerHandle) clearInterval(reconciliationWorkerHandle);
            if (platformBillingWorkerHandle) clearInterval(platformBillingWorkerHandle);
            if (notificationWorkerHandle) clearInterval(notificationWorkerHandle);
            if (whatsappWorkerHandle) clearInterval(whatsappWorkerHandle);
            if (retentionWorkerHandle) clearInterval(retentionWorkerHandle);

            server.close(async () => {
                await closeDatabase();
                logger.info('[SERVER] Shutdown complete.');
                process.exit(0);
            });

            // Force-exit if graceful close hangs longer than 10s.
            setTimeout(() => {
                logger.error('[SERVER] Forced shutdown after timeout.');
                process.exit(1);
            }, 10000).unref();
        };

        process.on('SIGINT', () => shutdown('SIGINT'));
        process.on('SIGTERM', () => shutdown('SIGTERM'));
        process.on('unhandledRejection', (reason) => {
            logger.error({ reason }, '[UNHANDLED REJECTION]');
        });
        process.on('uncaughtException', (err) => {
            logger.error({ err }, '[UNCAUGHT EXCEPTION]');
            // Uncaught exceptions leave the process in an unknown state —
            // exit and let systemd/NSSM/PM2 restart cleanly rather than
            // continuing to serve requests from a possibly-corrupt state.
            process.exit(1);
        });
    } catch (err) {
        logger.error({ err }, '[FATAL] Failed to start server');
        process.exit(1);
    }
}

bootstrap();
