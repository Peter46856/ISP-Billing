'use strict';
// Import first in lab entry points. Fixed loopback-only disposable target, never .env.
Object.assign(process.env, {
    NODE_ENV: 'test', TENANCY_ENABLED: 'false', DB_HOST: '127.0.0.1', DB_PORT: '15432', DB_USER: 'labuser',
    DB_PASSWORD: 'lab-only-password', DB_NAME: 'hotspot_integration_lab', DB_SSL: 'false',
    DB_STARTUP_RETRY_MAX_ATTEMPTS: '2', JWT_SECRET: 'lab-only-jwt-secret-abcdefghijklmnopqrstuvwxyz',
    ADMIN_USERNAME: 'lab-admin', ADMIN_PASSWORD_HASH: 'not-used-by-radius-lab',
    VOUCHER_ENCRYPTION_KEY: 'b'.repeat(64), RADIUS_BRIDGE_TOKEN: 'lab-bridge-token-abcdefghijklmnopqrstuvwxyz-123456789',
    RADIUS_BRIDGE_ALLOWED_IPS: '127.0.0.1,::1', RUN_WORKERS_EMBEDDED: 'false',
});
module.exports = { port: 14000, accessPassword: 'lab-access-password', radiusSecret: 'lab-radius-shared-secret-123456789' };
