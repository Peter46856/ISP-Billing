'use strict';

/**
 * ecosystem.config.js
 * PM2 process definitions. The app process does not embed workers.
 * Keep RUN_WORKERS_EMBEDDED=false in .env when starting this file.
 */

module.exports = {
    apps: [
        {
            name: 'hotspot-billing-payment-worker',
            script: 'workers/paymentEventWorker.js',
            instances: 1,
            exec_mode: 'fork',
            autorestart: true,
            restart_delay: 3000,
            watch: false,
            env: { NODE_ENV: 'production' },
        },
        {
            name: 'hotspot-billing-app',
            script: 'server.js',
            instances: 1,
            exec_mode: 'fork',
            autorestart: true,
            max_restarts: 20,
            restart_delay: 3000,
            watch: false,
            env: {
                NODE_ENV: 'production',
                RUN_WORKERS_EMBEDDED: 'false',
            },
        },
        {
            name: 'hotspot-billing-expiry-worker',
            script: 'workers/expiryWorker.js',
            instances: 1,
            exec_mode: 'fork',
            autorestart: true,
            max_restarts: 20,
            restart_delay: 3000,
            watch: false,
            env: {
                NODE_ENV: 'production',
            },
        },
        {
            name: 'hotspot-billing-reconciliation-worker',
            script: 'workers/reconciliationWorker.js',
            instances: 1,
            exec_mode: 'fork',
            autorestart: true,
            max_restarts: 20,
            restart_delay: 3000,
            watch: false,
            env: {
                NODE_ENV: 'production',
            },
        },
        {
            name: 'hotspot-billing-platform-billing-worker',
            script: 'workers/platformBillingWorker.js',
            instances: 1,
            exec_mode: 'fork',
            autorestart: true,
            max_restarts: 20,
            restart_delay: 3000,
            watch: false,
            env: {
                NODE_ENV: 'production',
            },
        },
        {
            name: 'hotspot-billing-notification-worker',
            script: 'workers/notificationWorker.js',
            instances: 1,
            exec_mode: 'fork',
            autorestart: true,
            max_restarts: 20,
            restart_delay: 3000,
            watch: false,
            env: {
                NODE_ENV: 'production',
            },
        },
        {
            name: 'hotspot-billing-whatsapp-worker',
            script: 'workers/whatsappWorker.js',
            instances: 1,
            exec_mode: 'fork',
            autorestart: true,
            max_restarts: 20,
            restart_delay: 3000,
            watch: false,
            env: {
                NODE_ENV: 'production',
            },
        },
        {
            name: 'hotspot-billing-retention-worker',
            script: 'workers/retentionWorker.js',
            instances: 1,
            exec_mode: 'fork',
            autorestart: true,
            max_restarts: 20,
            restart_delay: 3000,
            watch: false,
            env: {
                NODE_ENV: 'production',
            },
        },
    ],
};
