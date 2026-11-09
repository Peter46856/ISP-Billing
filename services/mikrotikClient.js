'use strict';

/**
 * services/mikrotikClient.js
 * Configured Axios instance for RouterOS v7 REST API over HTTPS.
 */

const https = require('https');
const axios = require('axios');
const { gateway } = require('./tenantGateways');
const { enabled } = require('../utils/tenantContext');

const CONNECTION_TIMEOUT_MS = 8000;

let clientInstance = null;

async function getMikrotikClient() {
    if (!enabled() && clientInstance) return clientInstance;

    const { host, port, user, password, useSsl } = await gateway('mikrotik');

    if (!host || !user || !password) {
        throw new Error(
            '[MIKROTIK CLIENT] Router credentials are not configured. ' +
            'Check MIKROTIK_HOST, MIKROTIK_USER, MIKROTIK_PASSWORD in your .env file.'
        );
    }

    const protocol = useSsl ? 'https' : 'http';
    const baseURL = `${protocol}://${host}:${port}/rest`;

    const httpsAgent = new https.Agent({
        rejectUnauthorized: enabled(),
        keepAlive: true,
    });

    const instance = axios.create({
        baseURL,
        timeout: CONNECTION_TIMEOUT_MS,
        maxRedirects: 0,
        httpsAgent: useSsl ? httpsAgent : undefined,
        auth: { username: user, password },
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        validateStatus: () => true,
    });

    if (!enabled()) clientInstance = instance;
    return instance;
}

function resetMikrotikClient() {
    clientInstance = null;
}

module.exports = { getMikrotikClient, resetMikrotikClient, CONNECTION_TIMEOUT_MS };
