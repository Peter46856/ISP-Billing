'use strict';

/**
 * services/voucherGenerator.js
 * Generates cryptographically secure 6-character voucher codes.
 * NOTE: the plaintext password returned here must be encrypted via
 * utils/crypto.js encryptSecret() before being persisted to
 * hotspot_users.password — see transactionProcessor.js.
 */

const crypto = require('crypto');

const SAFE_CHARSET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // excludes 0/O/1/I/L
const VOUCHER_LENGTH = 6;
const MAX_GENERATION_ATTEMPTS = 15;

function generateRandomCode() {
    let result = '';
    for (let i = 0; i < VOUCHER_LENGTH; i += 1) {
        const idx = crypto.randomInt(0, SAFE_CHARSET.length);
        result += SAFE_CHARSET[idx];
    }
    return result;
}

/**
 * @param {import('pg').PoolClient} client - active transaction client
 * @returns {Promise<{username: string, password: string}>} plaintext password
 */
async function generateUniqueVoucherCredentials(client) {
    let username = null;

    for (let attempt = 1; attempt <= MAX_GENERATION_ATTEMPTS; attempt += 1) {
        const candidate = generateRandomCode();
        // eslint-disable-next-line no-await-in-loop
        const existing = await client.query(
            'SELECT 1 FROM hotspot_users WHERE username = $1 LIMIT 1',
            [candidate]
        );
        if (existing.rowCount === 0) {
            username = candidate;
            break;
        }
    }

    if (!username) {
        throw new Error(`[VOUCHER] Failed to generate a unique username after ${MAX_GENERATION_ATTEMPTS} attempts.`);
    }

    const password = generateRandomCode();
    return { username, password };
}

module.exports = { generateUniqueVoucherCredentials, generateRandomCode };
