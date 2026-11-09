'use strict';

/**
 * middleware/auth.js
 *
 * JWT-based authentication for the admin API. Previously, gateway
 * configuration and plan management had no protection at all — anyone
 * on the LAN (or worse, anyone who reached the app port) could read or
 * rewrite gateways_config.credentials_json. This middleware requires a
 * valid bearer token, issued only via POST /api/admin/login with the
 * single admin account defined in .env (ADMIN_USERNAME / ADMIN_PASSWORD_HASH).
 *
 * This is intentionally a single-admin-account model, appropriate for a
 * self-hosted single-operator hotspot box. If you need multiple admin
 * accounts with different roles, extend this into a proper users table.
 */

const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const config = require('../config/env');

const BCRYPT_ROUNDS = 12;

/**
 * Verifies admin credentials and issues a signed JWT.
 * @param {string} username
 * @param {string} password
 * @returns {Promise<string|null>} JWT if valid, null if invalid
 */
async function authenticateAdmin(username, password) {
    if (require('../utils/tenantContext').enabled()) return require('../services/tenantIdentity').authenticate(username, password, 'ISP_ADMIN');
    if (username !== config.auth.adminUsername) {
        return null;
    }

    const isMatch = await bcrypt.compare(password, config.auth.adminPasswordHash);
    if (!isMatch) {
        return null;
    }

    return jwt.sign(
        { sub: username, role: 'admin' },
        config.auth.jwtSecret,
        { expiresIn: config.auth.jwtExpiresIn }
    );
}

/**
 * Express middleware: requires a valid `Authorization: Bearer <token>`
 * header. Attaches the decoded payload to req.admin on success.
 */
function requireAdminAuth(req, res, next) {
    if (require('../utils/tenantContext').enabled()) return require('../services/tenantIdentity').requireRole('ISP_ADMIN')(req, res, next);
    const authHeader = req.get('Authorization');

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Missing or malformed Authorization header.' });
    }

    const token = authHeader.slice('Bearer '.length).trim();

    try {
        const decoded = jwt.verify(token, config.auth.jwtSecret);
        req.admin = decoded;
        return next();
    } catch (err) {
        if (err.name === 'TokenExpiredError') {
            return res.status(401).json({ error: 'Session expired. Please log in again.' });
        }
        return res.status(401).json({ error: 'Invalid authentication token.' });
    }
}

/**
 * Utility for generating a bcrypt hash to place in ADMIN_PASSWORD_HASH.
 * Run manually: node -e "require('./middleware/auth').hashPasswordCli('yourpassword')"
 */
async function hashPasswordCli(plaintextPassword) {
    const hash = await bcrypt.hash(plaintextPassword, BCRYPT_ROUNDS);
    // eslint-disable-next-line no-console
    console.log(hash);
    return hash;
}

module.exports = { authenticateAdmin, requireAdminAuth, hashPasswordCli, BCRYPT_ROUNDS };
