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
const { requestContext } = require('./middleware/requestContext');
const { notFoundHandler, errorHandler } = require('./middleware/httpErrors');
const { startPaymentEventWorker } = require('./workers/paymentEventWorker');
const { startExpiryWorker } = require('./workers/expiryWorker');
const { startReconciliationWorker } = require('./workers/reconciliationWorker');
const { startPlatformBillingWorker } = require('./workers/platformBillingWorker');
const { startNotificationWorker } = require('./workers/notificationWorker');
const { startSubscriberNotificationWorker } = require('./workers/subscriberNotificationWorker');
const { startWhatsAppWorker } = require('./workers/whatsappWorker');
const { startRetentionWorker } = require('./workers/retentionWorker');

const webhookRoutes = require('./routes/webhookRoutes');
const publicRoutes = require('./routes/publicRoutes');
const adminRoutes = require('./routes/adminRoutes');
const { getHealth, getAttention, getMetrics } = require('./controllers/healthController');

const app = express();
app.disable('x-powered-by');

// Required for req.ip to reflect the real client IP when behind Cloudflare
// Tunnel / Nginx (see middleware/verifyMpesaSource.js and rate limiting).
if (config.server.trustProxy) {
    app.set('trust proxy', 1);
}

// Correlation id first, so logging, metrics and error responses all agree.
app.use(requestContext);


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
        genReqId: (req) => req.id,
        redact: [
            'req.headers.authorization',
            'req.headers.cookie',
            'req.headers["x-ops-token"]',
            'res.headers["set-cookie"]',
        ],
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
app.use(notFoundHandler);

// Centralized error boundary.
app.use(errorHandler);

async function bootstrap() {
    try {
        await initializeDatabase();

        const server = app.listen(config.server.port, config.server.host, () => {
            logger.info(`[SERVER] Listening on ${config.server.host}:${config.server.port} (${config.env})`);
        });
        server.headersTimeout = config.server.headersTimeoutMs;
        server.requestTimeout = config.server.requestTimeoutMs;
        server.keepAliveTimeout = config.server.keepAliveTimeoutMs;
        server.maxHeadersCount = 100;

        // Embedded worker mode: for a small single-box deployment it is
        // simplest to run the background workers inside this same process.
        // For higher-availability setups run each workers/*.js entry point as a
        // separate service and set RUN_WORKERS_EMBEDDED=false.
        const workerHandles = [];
        if (process.env.RUN_WORKERS_EMBEDDED !== 'false') {
            workerHandles.push(
                startPaymentEventWorker(),
                startExpiryWorker(),
                startReconciliationWorker(),
                startPlatformBillingWorker(),
                startNotificationWorker(),
                startSubscriberNotificationWorker(),
                startWhatsAppWorker(),
                startRetentionWorker()
            );
        } else {
            logger.info('[SERVER] RUN_WORKERS_EMBEDDED=false — expecting workers to run as separate processes.');
        }

        let shuttingDown = false;
        const shutdown = async (signal) => {
            if (shuttingDown) return;
            shuttingDown = true;
            logger.info(`[SERVER] Received ${signal}. Shutting down gracefully...`);

            for (const handle of workerHandles) clearInterval(handle);

            const forceTimer = setTimeout(() => {
                logger.error('[SERVER] Forced shutdown after timeout; closing active sockets.');
                server.closeAllConnections?.();
                process.exit(1);
            }, config.server.shutdownGraceMs);
            forceTimer.unref();

            server.close(async (closeErr) => {
                clearTimeout(forceTimer);
                try {
                    await closeDatabase();
                } catch (err) {
                    logger.error({ err }, '[SERVER] Error closing database during shutdown.');
                    process.exit(1);
                }
                if (closeErr) {
                    logger.error({ err: closeErr }, '[SERVER] HTTP server close failed.');
                    process.exit(1);
                }
                logger.info('[SERVER] Shutdown complete.');
                process.exit(0);
            });

            // Drop idle keep-alive sockets immediately so close() can finish
            // while in-flight requests are still allowed to complete.
            server.closeIdleConnections?.();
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
