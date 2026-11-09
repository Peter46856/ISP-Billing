'use strict';

/**
 * controllers/adminController.js
 * All routes here are mounted behind requireAdminAuth (see routes/adminRoutes.js).
 * Every mutating action is written to admin_audit_log.
 */

const { query } = require('../db');
const { authenticateAdmin } = require('../middleware/auth');
const { encryptSecret } = require('../utils/crypto');
const logger = require('../utils/logger');

async function writeAuditLog(req, action, resourceType, resourceId, details) {
    try {
        await query(
            `INSERT INTO admin_audit_log (admin_username, action, resource_type, resource_id, details_json, ip_address)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [req.admin?.sub || 'unknown', action, resourceType, String(resourceId), JSON.stringify(details || {}), req.ip]
        );
    } catch (err) {
        logger.error({ err }, '[AUDIT LOG] Failed to write audit entry');
    }
}

/**
 * POST /api/admin/login
 * Body: { username, password }
 */
async function login(req, res) {
    try {
        const { username, password } = req.body || {};
        if (!username || !password) {
            return res.status(400).json({ error: 'Username and password are required.' });
        }

        const token = await authenticateAdmin(username, password);
        if (!token) {
            logger.warn({ username, ip: req.ip }, '[ADMIN] Failed login attempt');
            return res.status(401).json({ error: 'Invalid credentials.' });
        }

        return res.status(200).json({ token });
    } catch (err) {
        logger.error({ err }, '[ADMIN] Login error');
        return res.status(500).json({ error: 'Login failed.' });
    }
}

/**
 * GET /api/admin/gateways
 * Returns gateway configs with credentials_json REDACTED — the raw
 * secrets are never sent back over the API once stored, only their key
 * names, so an admin can confirm what's configured without secrets
 * traveling over the wire again.
 */
async function listGateways(req, res) {
    try {
        const result = await query(
            `SELECT id, provider_name, is_active, updated_at, credentials_json FROM gateways_config ORDER BY provider_name`
        );

        const redacted = result.rows.map((row) => ({
            ...row,
            credentials_json: Object.keys(row.credentials_json || {}).reduce((acc, key) => {
                acc[key] = '••••••••';
                return acc;
            }, {}),
        }));

        return res.status(200).json({ gateways: redacted });
    } catch (err) {
        logger.error({ err }, '[ADMIN] Failed to list gateways');
        return res.status(500).json({ error: 'Could not load gateway configuration.' });
    }
}

/**
 * PUT /api/admin/gateways/:providerName
 * Body: { credentials: {...}, is_active: boolean }
 * Sensitive fields (consumer_secret, passkey, webhook_secret, router
 * password) are encrypted before storage via encryptSecret.
 */
const SENSITIVE_CREDENTIAL_FIELDS = ['consumer_secret', 'passkey', 'webhook_secret', 'router_pass', 'api_key'];

async function upsertGateway(req, res) {
    try {
        const { providerName } = req.params;
        const { credentials, is_active: isActive } = req.body || {};

        const validProviders = ['MPESA_DARAJA', 'AIRTEL_MONEY', 'MIKROTIK_ROUTER', 'CASH_MANUAL'];
        if (!validProviders.includes(providerName)) {
            return res.status(400).json({ error: `provider_name must be one of: ${validProviders.join(', ')}` });
        }

        if (!credentials || typeof credentials !== 'object') {
            return res.status(400).json({ error: 'credentials object is required.' });
        }

        const encryptedCredentials = { ...credentials };
        for (const field of SENSITIVE_CREDENTIAL_FIELDS) {
            if (encryptedCredentials[field]) {
                encryptedCredentials[field] = encryptSecret(String(encryptedCredentials[field]));
            }
        }

        const result = await query(
            `INSERT INTO gateways_config (provider_name, credentials_json, is_active)
             VALUES ($1, $2, $3)
             ON CONFLICT (provider_name)
             DO UPDATE SET credentials_json = $2, is_active = $3, updated_at = NOW()
             RETURNING id, provider_name, is_active, updated_at`,
            [providerName, JSON.stringify(encryptedCredentials), isActive !== false]
        );

        await writeAuditLog(req, 'UPSERT_GATEWAY', 'gateways_config', providerName, { is_active: isActive });

        return res.status(200).json({ gateway: result.rows[0] });
    } catch (err) {
        logger.error({ err }, '[ADMIN] Failed to upsert gateway');
        return res.status(500).json({ error: 'Could not save gateway configuration.' });
    }
}

/**
 * GET /api/admin/plans (includes inactive, unlike the public endpoint)
 */
async function listAllPlans(req, res) {
    try {
        const result = await query(`SELECT * FROM pricing_plans ORDER BY price_kes ASC`);
        return res.status(200).json({ plans: result.rows });
    } catch (err) {
        logger.error({ err }, '[ADMIN] Failed to list plans');
        return res.status(500).json({ error: 'Could not load plans.' });
    }
}

/**
 * POST /api/admin/plans
 */
async function createPlan(req, res) {
    try {
        const { plan_name, price_kes, speed_limit_up_down, session_duration_mins, data_cap_bytes, is_active } = req.body || {};

        if (!plan_name || price_kes === undefined || !speed_limit_up_down || !session_duration_mins) {
            return res.status(400).json({ error: 'plan_name, price_kes, speed_limit_up_down, and session_duration_mins are required.' });
        }

        const result = await query(
            `INSERT INTO pricing_plans (plan_name, price_kes, speed_limit_up_down, session_duration_mins, data_cap_bytes, is_active)
             VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
            [plan_name, price_kes, speed_limit_up_down, session_duration_mins, data_cap_bytes || null, is_active !== false]
        );

        await writeAuditLog(req, 'CREATE_PLAN', 'pricing_plans', result.rows[0].id, req.body);

        return res.status(201).json({ plan: result.rows[0] });
    } catch (err) {
        logger.error({ err }, '[ADMIN] Failed to create plan');
        if (err.code === '23505') {
            return res.status(409).json({ error: 'A plan with that name already exists.' });
        }
        return res.status(500).json({ error: 'Could not create plan.' });
    }
}

/**
 * PATCH /api/admin/plans/:id
 */
async function updatePlan(req, res) {
    try {
        const { id } = req.params;
        const fields = req.body || {};
        const allowedFields = ['plan_name', 'price_kes', 'speed_limit_up_down', 'session_duration_mins', 'data_cap_bytes', 'is_active'];

        const setClauses = [];
        const values = [];
        let paramIndex = 1;

        for (const field of allowedFields) {
            if (fields[field] !== undefined) {
                setClauses.push(`${field} = $${paramIndex}`);
                values.push(fields[field]);
                paramIndex += 1;
            }
        }

        if (setClauses.length === 0) {
            return res.status(400).json({ error: 'No valid fields provided to update.' });
        }

        values.push(id);
        const result = await query(
            `UPDATE pricing_plans SET ${setClauses.join(', ')} WHERE id = $${paramIndex} RETURNING *`,
            values
        );

        if (result.rowCount === 0) {
            return res.status(404).json({ error: 'Plan not found.' });
        }

        await writeAuditLog(req, 'UPDATE_PLAN', 'pricing_plans', id, fields);

        return res.status(200).json({ plan: result.rows[0] });
    } catch (err) {
        logger.error({ err }, '[ADMIN] Failed to update plan');
        return res.status(500).json({ error: 'Could not update plan.' });
    }
}

/**
 * GET /api/admin/transactions?status=&limit=&offset=
 * Basic transaction listing for reconciliation/support lookups.
 */
async function listTransactions(req, res) {
    try {
        const { status, limit = 50, offset = 0 } = req.query;
        const params = [];
        let whereClause = '';

        if (status) {
            params.push(status);
            whereClause = `WHERE status = $${params.length}`;
        }

        params.push(Math.min(Number(limit) || 50, 200));
        params.push(Number(offset) || 0);

        const result = await query(
            `SELECT id, provider, reference_id, phone, amount, status, plan_id, created_at, updated_at
             FROM transactions ${whereClause}
             ORDER BY created_at DESC
             LIMIT $${params.length - 1} OFFSET $${params.length}`,
            params
        );

        return res.status(200).json({ transactions: result.rows });
    } catch (err) {
        logger.error({ err }, '[ADMIN] Failed to list transactions');
        return res.status(500).json({ error: 'Could not load transactions.' });
    }
}

/**
 * GET /api/admin/provisioning-queue
 * Visibility into pending/failed MikroTik reconciliation items.
 */
async function listProvisioningQueue(req, res) {
    try {
        const result = await query(
            `SELECT pq.id, pq.hotspot_user_id, hu.username, pq.operation, pq.status,
                    pq.attempts, pq.max_attempts, pq.last_error, pq.next_attempt_at, pq.created_at
             FROM provisioning_queue pq
             JOIN hotspot_users hu ON hu.id = pq.hotspot_user_id
             WHERE pq.status IN ('PENDING', 'FAILED_PERMANENTLY')
             ORDER BY pq.created_at DESC
             LIMIT 100`
        );
        return res.status(200).json({ queue: result.rows });
    } catch (err) {
        logger.error({ err }, '[ADMIN] Failed to list provisioning queue');
        return res.status(500).json({ error: 'Could not load provisioning queue.' });
    }
}

async function listPaymentEvents(req, res) {
    const allowed = ['PENDING', 'PROCESSED', 'REVIEW', 'DISMISSED'];
    const status = req.query.status || 'REVIEW';
    if (!allowed.includes(status)) return res.status(400).json({ error: 'Invalid event status.' });
    try {
        const result = await query(`SELECT id, provider, status, attempts, last_error,
            created_at, next_attempt_at, processed_at FROM payment_events
            WHERE status = $1 ORDER BY created_at DESC LIMIT 100`, [status]);
        return res.json({ events: result.rows });
    } catch (err) {
        logger.error({ err }, '[ADMIN] Payment events lookup failed');
        return res.status(500).json({ error: 'Could not load payment events.' });
    }
}

module.exports = {
    listPaymentEvents,
    login,
    listGateways,
    upsertGateway,
    listAllPlans,
    createPlan,
    updatePlan,
    listTransactions,
    listProvisioningQueue,
};
