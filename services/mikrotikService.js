'use strict';

/**
 * services/mikrotikService.js
 * Native RouterOS v7 REST API integration for /ip/hotspot/user management.
 */

const { getMikrotikClient } = require('./mikrotikClient');
const logger = require('../utils/logger');

class MikrotikApiError extends Error {
    constructor(message, { statusCode = null, routerBody = null, cause = null } = {}) {
        super(message);
        this.name = 'MikrotikApiError';
        this.statusCode = statusCode;
        this.routerBody = routerBody;
        this.cause = cause;
    }
}

function wrapNetworkError(err, context) {
    if (err.code === 'ECONNABORTED') {
        return new MikrotikApiError(`[MIKROTIK] Timed out while ${context}.`, { cause: err });
    }
    if (err.code === 'ECONNREFUSED') {
        return new MikrotikApiError(`[MIKROTIK] Connection refused while ${context}. Verify REST/www-ssl is enabled.`, { cause: err });
    }
    if (err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN') {
        return new MikrotikApiError(`[MIKROTIK] Could not resolve router host while ${context}.`, { cause: err });
    }
    return new MikrotikApiError(`[MIKROTIK] Unexpected network error while ${context}: ${err.message}`, { cause: err });
}

async function executeRequest(requestFn, context) {
    let response;
    try {
        response = await requestFn();
    } catch (err) {
        throw wrapNetworkError(err, context);
    }

    if (response.status >= 200 && response.status < 300) {
        return response.data;
    }

    const routerMessage = response.data?.detail || response.data?.message || JSON.stringify(response.data);
    throw new MikrotikApiError(
        `[MIKROTIK] Router rejected request while ${context} (HTTP ${response.status}): ${routerMessage}`,
        { statusCode: response.status, routerBody: response.data }
    );
}

async function findHotspotUserByUsername(username) {
    const client = await getMikrotikClient();
    const data = await executeRequest(
        () => client.get('/ip/hotspot/user', { params: { name: username } }),
        `looking up hotspot user "${username}"`
    );
    if (!Array.isArray(data) || data.length === 0) return null;
    return data.find((u) => u.name === username) || data[0];
}

async function hotspotUserExists(username) {
    return (await findHotspotUserByUsername(username)) !== null;
}

async function createHotspotUser(username, password, profileName, limitUptime, comment, dataLimit) {
    const client = await getMikrotikClient();
    const body = { name: username, password, profile: profileName, 'limit-uptime': limitUptime, 'limit-bytes-total': dataLimit, comment };
    return executeRequest(() => client.post('/ip/hotspot/user', body), `creating hotspot user "${username}"`);
}

async function updateHotspotUser(routerId, fields) {
    const client = await getMikrotikClient();
    const encodedId = encodeURIComponent(routerId);
    return executeRequest(() => client.patch(`/ip/hotspot/user/${encodedId}`, fields), `updating hotspot user (id=${routerId})`);
}

function toRouterOsUptimeString(sessionDurationMins) {
    const mins = Number(sessionDurationMins);
    if (!Number.isFinite(mins) || mins <= 0) {
        throw new Error(`[MIKROTIK] Invalid session_duration_mins value: ${sessionDurationMins}`);
    }
    return `${Math.round(mins)}m`;
}

/**
 * Creates or updates a hotspot user on the router. Throws MikrotikApiError
 * on failure — callers (transactionProcessor, reconciliationWorker) are
 * responsible for enqueueing a provisioning_queue retry on catch.
 */
async function createOrUpdateMikrotikUser(username, password, profileName, sessionDurationMins, transactionReference = '', dataCapBytes = null) {
    if (!username || !password || !profileName) {
        throw new MikrotikApiError('[MIKROTIK] Missing required parameters: username, password, profileName.');
    }

    const limitUptime = toRouterOsUptimeString(sessionDurationMins);
    const dataLimit=dataCapBytes==null?'0':String(dataCapBytes);
    if(!/^\d+$/.test(dataLimit)||BigInt(dataLimit)>9223372036854775807n)throw new MikrotikApiError('Invalid Hotspot byte limit.');
    const comment = transactionReference ? `TXN:${transactionReference}` : 'Auto-provisioned voucher';

    logger.info({ username, profile: profileName, limitUptime }, '[MIKROTIK] Provisioning hotspot user');

    const existingUser = await findHotspotUserByUsername(username);

    if (existingUser) {
        const updated = await updateHotspotUser(existingUser['.id'], {
            password, profile: profileName, 'limit-uptime': limitUptime, 'limit-bytes-total': dataLimit, comment,
        });
        logger.info({ username, routerId: existingUser['.id'] }, '[MIKROTIK] Updated existing hotspot user');
        return { success: true, action: 'updated', routerId: updated['.id'] || existingUser['.id'] };
    }

    const created = await createHotspotUser(username, password, profileName, limitUptime, comment, dataLimit);
    logger.info({ username, routerId: created['.id'] }, '[MIKROTIK] Created new hotspot user');
    return { success: true, action: 'created', routerId: created['.id'] };
}

/**
 * Removes a hotspot user from the router — used by the expiry worker.
 */
async function removeHotspotUser(username) {
    const existingUser = await findHotspotUserByUsername(username);
    if (!existingUser) {
        logger.warn({ username }, '[MIKROTIK] Attempted to remove non-existent hotspot user');
        return { success: true, removed: false };
    }

    const client = await getMikrotikClient();
    const encodedId = encodeURIComponent(existingUser['.id']);
    await executeRequest(() => client.delete(`/ip/hotspot/user/${encodedId}`), `removing hotspot user "${username}"`);
    logger.info({ username, routerId: existingUser['.id'] }, '[MIKROTIK] Removed hotspot user');
    return { success: true, removed: true };
}

/**
 * Forcibly disconnects any active session for a user without deleting the
 * user record itself — used by the expiry worker as a first step so an
 * already-connected client is kicked off immediately at expiry, even
 * before the user entry is removed.
 */
async function disconnectActiveSession(username) {
    const client = await getMikrotikClient();
    const data = await executeRequest(
        () => client.get('/ip/hotspot/active', { params: { user: username } }),
        `looking up active session for "${username}"`
    );

    if (!Array.isArray(data) || data.length === 0) {
        return { success: true, disconnected: false };
    }

    for (const session of data) {
        const encodedId = encodeURIComponent(session['.id']);
        // eslint-disable-next-line no-await-in-loop
        await executeRequest(
            () => client.delete(`/ip/hotspot/active/${encodedId}`),
            `disconnecting active session for "${username}"`
        );
    }

    logger.info({ username, count: data.length }, '[MIKROTIK] Disconnected active sessions');
    return { success: true, disconnected: true, count: data.length };
}

async function pingMikrotikRouter() {
    try {
        const client = await getMikrotikClient();
        const data = await executeRequest(() => client.get('/system/identity'), 'checking router connectivity');
        return { reachable: true, identity: data?.name || 'unknown' };
    } catch (err) {
        return { reachable: false, error: err.message };
    }
}

module.exports = {
    createOrUpdateMikrotikUser,
    findHotspotUserByUsername,
    hotspotUserExists,
    createHotspotUser,
    updateHotspotUser,
    removeHotspotUser,
    disconnectActiveSession,
    pingMikrotikRouter,
    toRouterOsUptimeString,
    MikrotikApiError,
};
