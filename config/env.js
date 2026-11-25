'use strict';

/**
 * config/env.js
 * Centralized, validated environment configuration. All modules read
 * config from here instead of touching process.env directly.
 */

const path = require('path');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

function requireEnv(key) {
    const value = process.env[key];
    if (value === undefined || value === null || value.trim() === '') {
        throw new Error(
            `[CONFIG ERROR] Missing required environment variable: ${key}. ` +
            `Check your .env file against .env.example.`
        );
    }
    return value;
}

function optionalEnv(key, fallback) {
    const value = process.env[key];
    return value === undefined || value === null || value.trim() === '' ? fallback : value;
}

function toInt(value, fallback) {
    const parsed = parseInt(value, 10);
    return Number.isNaN(parsed) ? fallback : parsed;
}

function toBool(value, fallback) {
    if (value === undefined || value === null || value.trim() === '') return fallback;
    return value.trim().toLowerCase() === 'true';
}

function toArray(value, fallback) {
    if (value === undefined || value === null || value.trim() === '') return fallback;
    return value.split(',').map((v) => v.trim()).filter(Boolean);
}

const NODE_ENV = optionalEnv('NODE_ENV', 'development');
const isProduction = NODE_ENV === 'production';

// Secrets that MUST be strong in production. We fail startup in production
// if these are missing or left at an obviously weak default, rather than
// silently booting with an insecure configuration.
function requireProductionSecret(key, minLength = 32) {
    const value = requireEnv(key);
    if (isProduction && value.length < minLength) {
        throw new Error(
            `[CONFIG ERROR] ${key} must be at least ${minLength} characters in production. ` +
            `Generate one with: node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`
        );
    }
    return value;
}

const config = Object.freeze({
    env: NODE_ENV,
    isProduction,

    server: Object.freeze({
        port: toInt(process.env.PORT, 4000),
        host: optionalEnv('HOST', '0.0.0.0'),
        // Defaults to FALSE. Only enable this when the app is actually
        // behind a reverse proxy/tunnel that overwrites X-Forwarded-For.
        // Leaving it on while directly exposed lets clients spoof their IP,
        // which defeats the M-Pesa allowlist and per-IP rate limits.
        trustProxy: toBool(process.env.TRUST_PROXY, false),
        // HTTP server limits. Request timeout covers slow request bodies;
        // headers timeout protects against slowloris-style header tricks.
        requestTimeoutMs: toInt(process.env.HTTP_REQUEST_TIMEOUT_MS, 30000),
        headersTimeoutMs: toInt(process.env.HTTP_HEADERS_TIMEOUT_MS, 15000),
        keepAliveTimeoutMs: toInt(process.env.HTTP_KEEP_ALIVE_TIMEOUT_MS, 65000),
        // How long graceful shutdown waits for in-flight requests before
        // closing sockets and exiting non-zero.
        shutdownGraceMs: toInt(process.env.SHUTDOWN_GRACE_MS, 12000),
        // Public origin used for one-time invitation links (owner/ISP
        // setup) and any absolute URL printed by CLI helpers. Empty means
        // "use http://127.0.0.1:<port>" for local installations.
        publicBaseUrl: optionalEnv('PUBLIC_BASE_URL', '').replace(/\/+$/, ''),
    }),

    db: Object.freeze({
        host: requireEnv('DB_HOST'),
        port: toInt(process.env.DB_PORT, 5432),
        user: requireEnv('DB_USER'),
        password: requireEnv('DB_PASSWORD'),
        database: requireEnv('DB_NAME'),
        ssl: toBool(process.env.DB_SSL, false),
        pool: Object.freeze({
            max: toInt(process.env.DB_POOL_MAX, 20),
            min: toInt(process.env.DB_POOL_MIN, 2),
            idleTimeoutMillis: toInt(process.env.DB_POOL_IDLE_TIMEOUT_MS, 30000),
            connectionTimeoutMillis: toInt(process.env.DB_POOL_CONN_TIMEOUT_MS, 5000),
        }),
        startupRetry: Object.freeze({
            maxAttempts: toInt(process.env.DB_STARTUP_RETRY_MAX_ATTEMPTS, 10),
            delayMs: toInt(process.env.DB_STARTUP_RETRY_DELAY_MS, 3000),
        }),
    }),

    mikrotik: Object.freeze({
        host: optionalEnv('MIKROTIK_HOST', ''),
        port: toInt(process.env.MIKROTIK_PORT, 443),
        user: optionalEnv('MIKROTIK_USER', ''),
        password: optionalEnv('MIKROTIK_PASSWORD', ''),
        useSsl: toBool(process.env.MIKROTIK_USE_SSL, true),
        // Public IP or CIDR of this billing server. When set, the generated
        // RouterOS setup script restricts the REST API user and firewall to it.
        apiAllowedSource: optionalEnv('MIKROTIK_API_ALLOWED_SOURCE', ''),
    }),

    mpesa: Object.freeze({
        consumerKey: optionalEnv('MPESA_CONSUMER_KEY', ''),
        consumerSecret: optionalEnv('MPESA_CONSUMER_SECRET', ''),
        shortcode: optionalEnv('MPESA_SHORTCODE', ''),
        passkey: optionalEnv('MPESA_PASSKEY', ''),
        callbackUrl: optionalEnv('MPESA_CALLBACK_URL', ''),
        environment: optionalEnv('MPESA_ENVIRONMENT', 'sandbox'),
        baseUrl: optionalEnv('MPESA_ENVIRONMENT', 'sandbox') === 'production'
            ? 'https://api.safaricom.co.ke'
            : 'https://sandbox.safaricom.co.ke',
    }),

    aggregator: Object.freeze({
        apiKey: optionalEnv('AGGREGATOR_API_KEY', ''),
        baseUrl: optionalEnv('AGGREGATOR_BASE_URL', ''),
        webhookSecret: optionalEnv('AGGREGATOR_WEBHOOK_SECRET', ''),
    }),

    // Trusted source IPs for the M-Pesa webhook. Defense-in-depth on top
    // of (not a replacement for) network-level allowlisting at the
    // reverse proxy / firewall. Safaricom publishes its outbound IP
    // ranges in the Daraja integration guide; populate MPESA_TRUSTED_IPS
    // in .env with those ranges before going live.
    mpesaTrustedIps: toArray(process.env.MPESA_TRUSTED_IPS, []),

    // C2B confirmation/validation callbacks credit money, so an empty
    // allowlist is always rejected (503) rather than failing open.
    c2bTrustedIps: toArray(process.env.MPESA_C2B_TRUSTED_IPS, []),

    auth: Object.freeze({
        jwtSecret: requireProductionSecret('JWT_SECRET'),
        jwtExpiresIn: optionalEnv('JWT_EXPIRES_IN', '8h'),
        adminUsername: process.env.TENANCY_ENABLED === 'true' ? optionalEnv('ADMIN_USERNAME', '') : requireEnv('ADMIN_USERNAME'),
        // bcrypt hash of the admin password — never a plaintext password.
        adminPasswordHash: process.env.TENANCY_ENABLED === 'true' ? optionalEnv('ADMIN_PASSWORD_HASH', '') : requireEnv('ADMIN_PASSWORD_HASH'),
    }),

    security: Object.freeze({
        // 32-byte (64 hex char) key used for AES-256-GCM encryption of
        // voucher passwords at rest. Generate with:
        //   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
        voucherEncryptionKey: requireProductionSecret('VOUCHER_ENCRYPTION_KEY', 64),
    }),

    rateLimit: Object.freeze({
        windowMs: toInt(process.env.RATE_LIMIT_WINDOW_MS, 60000),
        publicMax: toInt(process.env.RATE_LIMIT_PUBLIC_MAX, 30),
        webhookMax: toInt(process.env.RATE_LIMIT_WEBHOOK_MAX, 120),
        adminMax: toInt(process.env.RATE_LIMIT_ADMIN_MAX, 60),
    }),

    radius: Object.freeze({
        bridgeToken: optionalEnv('RADIUS_BRIDGE_TOKEN', ''),
        allowedIps: toArray(process.env.RADIUS_BRIDGE_ALLOWED_IPS, ['127.0.0.1', '::1']),
    }),

    ops: Object.freeze({
        healthToken: optionalEnv('OPS_HEALTH_TOKEN', ''),
        // An unmatched PayBill confirmation older than this is reported by
        // /health/attention so it cannot sit unnoticed after go-live.
        paybillReviewStaleMinutes: toInt(process.env.PAYBILL_REVIEW_STALE_MINUTES, 60),
    }),

    workers: Object.freeze({
        expirySweepIntervalMs: toInt(process.env.EXPIRY_SWEEP_INTERVAL_MS, 60000),
        reconciliationIntervalMs: toInt(process.env.RECONCILIATION_INTERVAL_MS, 30000),
        reconciliationMaxAttempts: toInt(process.env.RECONCILIATION_MAX_ATTEMPTS, 8),
        pendingTransactionTimeoutMins: toInt(process.env.PENDING_TX_TIMEOUT_MINS, 5),
    }),

    // Operational data lifecycle. Only terminal rows are ever deleted, and a
    // value of 0 disables that deletion entirely. Audit retention defaults to
    // "keep forever" because it may be needed for disputes/compliance.
    retention: Object.freeze({
        intervalMs: toInt(process.env.RETENTION_INTERVAL_MS, 60 * 60 * 1000),
        batchSize: toInt(process.env.RETENTION_BATCH_SIZE, 5000),
        paymentEventDays: toInt(process.env.RETENTION_PAYMENT_EVENT_DAYS, 30),
        statusCheckDays: toInt(process.env.RETENTION_STATUS_CHECK_DAYS, 30),
        serviceNetworkJobDays: toInt(process.env.RETENTION_SERVICE_JOB_DAYS, 14),
        notificationDays: toInt(process.env.RETENTION_NOTIFICATION_DAYS, 90),
        acsActionDays: toInt(process.env.RETENTION_ACS_ACTION_DAYS, 90),
        trafficLogDays: toInt(process.env.RETENTION_TRAFFIC_LOG_DAYS, 90),
    }),

    backup: Object.freeze({
        dir: optionalEnv('BACKUP_DIR', path.resolve(process.cwd(), 'backups')),
        retentionDays: toInt(process.env.BACKUP_RETENTION_DAYS, 14),
        // Optional command run after a successful dump. "{file}" is replaced
        // with the absolute path, e.g. `rclone copy "{file}" remote:hotspot`.
        uploadCommand: optionalEnv('BACKUP_UPLOAD_COMMAND', ''),
    }),

    cors: Object.freeze({
        // The captive portal is normally served same-origin from the
        // backend or from the router itself; only add origins here if
        // the portal is hosted separately.
        allowedOrigins: toArray(process.env.CORS_ALLOWED_ORIGINS, []),
    }),
});

module.exports = config;
