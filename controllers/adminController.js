'use strict';

/**
 * controllers/adminController.js
 * All routes here are mounted behind requireAdminAuth (see routes/adminRoutes.js).
 * Every mutating action is written to admin_audit_log.
 */

const { query, withTransaction } = require('../db');
const { authenticateAdmin } = require('../middleware/auth');
const { encryptSecret } = require('../utils/crypto');
const { requireReason, requireConfirmation, audit: lifecycleAudit } = require('../utils/recordManagement');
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
        const includeArchived = req.query.include_archived === 'true';
        const result = await query(`SELECT * FROM pricing_plans ${includeArchived ? '' : 'WHERE archived_at IS NULL'} ORDER BY price_kes ASC`);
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
        const { plan_name, price_kes, speed_limit_up_down, session_duration_mins, data_cap_bytes, validity_days, bandwidth_limit_kbps, is_active } = req.body || {};

        if (!plan_name || price_kes === undefined || !speed_limit_up_down || !session_duration_mins) {
            return res.status(400).json({ error: 'plan_name, price_kes, speed_limit_up_down, and session_duration_mins are required.' });
        }
        if (validity_days !== undefined && validity_days !== null && validity_days !== '' && (!Number.isSafeInteger(Number(validity_days)) || Number(validity_days) < 1)) {
            return res.status(400).json({ error: 'validity_days must be a positive whole number or blank.' });
        }
        if (bandwidth_limit_kbps !== undefined && bandwidth_limit_kbps !== null && bandwidth_limit_kbps !== '' && (!Number.isSafeInteger(Number(bandwidth_limit_kbps)) || Number(bandwidth_limit_kbps) < 1)) {
            return res.status(400).json({ error: 'bandwidth_limit_kbps must be a positive whole number or blank.' });
        }

        const result = await query(
            `INSERT INTO pricing_plans (plan_name, price_kes, speed_limit_up_down, session_duration_mins, data_cap_bytes, validity_days, bandwidth_limit_kbps, is_active)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
            [plan_name, price_kes, speed_limit_up_down, session_duration_mins, data_cap_bytes || null,
                validity_days === '' || validity_days === undefined ? null : validity_days || null,
                bandwidth_limit_kbps === '' || bandwidth_limit_kbps === undefined ? null : bandwidth_limit_kbps || null,
                is_active !== false]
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
 * Plan edits never change issued invoices or vouchers already purchased.
 */
async function updatePlan(req, res) {
    const id = Number(req.params.id);
    const fields = req.body || {};
    let reason;
    try {
        reason = requireReason(fields.reason);
        if (!Number.isSafeInteger(id) || id < 1) throw Object.assign(new Error('Invalid plan ID.'), { status: 400 });
        const updates = {};
        if (fields.plan_name !== undefined) {
            if (typeof fields.plan_name !== 'string' || !fields.plan_name.trim() || fields.plan_name.length > 100) throw Object.assign(new Error('Enter a plan name of at most 100 characters.'), { status: 400 });
            updates.plan_name = fields.plan_name.trim();
        }
        if (fields.price_kes !== undefined) {
            const price = Number(fields.price_kes);
            if (!Number.isFinite(price) || price < 0 || price > 99999999.99) throw Object.assign(new Error('Price must be between 0 and 99,999,999.99 KES.'), { status: 400 });
            updates.price_kes = price;
        }
        if (fields.speed_limit_up_down !== undefined) {
            if (typeof fields.speed_limit_up_down !== 'string' || !/^\d+[kKmMgG]?\/\d+[kKmMgG]?$/.test(fields.speed_limit_up_down)) throw Object.assign(new Error('Use an upload/download rate such as 5M/10M.'), { status: 400 });
            updates.speed_limit_up_down = fields.speed_limit_up_down;
        }
        if (fields.session_duration_mins !== undefined) {
            if (!Number.isSafeInteger(fields.session_duration_mins) || fields.session_duration_mins < 1) throw Object.assign(new Error('Session duration must be a positive whole number of minutes.'), { status: 400 });
            updates.session_duration_mins = fields.session_duration_mins;
        }
        if (fields.data_cap_bytes !== undefined) {
            if (fields.data_cap_bytes === null || fields.data_cap_bytes === '') updates.data_cap_bytes = null;
            else if (!Number.isSafeInteger(fields.data_cap_bytes) || fields.data_cap_bytes < 0) throw Object.assign(new Error('Data cap must be a non-negative whole number of bytes, or blank.'), { status: 400 });
            else updates.data_cap_bytes = fields.data_cap_bytes;
        }
        if (fields.validity_days !== undefined) {
            if (fields.validity_days === null || fields.validity_days === '') updates.validity_days = null;
            else if (!Number.isSafeInteger(Number(fields.validity_days)) || Number(fields.validity_days) < 1) throw Object.assign(new Error('Validity days must be a positive whole number or blank.'), { status: 400 });
            else updates.validity_days = Number(fields.validity_days);
        }
        if (fields.bandwidth_limit_kbps !== undefined) {
            if (fields.bandwidth_limit_kbps === null || fields.bandwidth_limit_kbps === '') updates.bandwidth_limit_kbps = null;
            else if (!Number.isSafeInteger(Number(fields.bandwidth_limit_kbps)) || Number(fields.bandwidth_limit_kbps) < 1) throw Object.assign(new Error('Bandwidth limit must be a positive whole number of kbps or blank.'), { status: 400 });
            else updates.bandwidth_limit_kbps = Number(fields.bandwidth_limit_kbps);
        }
        if (fields.is_active !== undefined) {
            if (typeof fields.is_active !== 'boolean') throw Object.assign(new Error('is_active must be a boolean.'), { status: 400 });
            updates.is_active = fields.is_active;
        }
        if (!Object.keys(updates).length) throw Object.assign(new Error('No valid fields provided to update.'), { status: 400 });
        const plan = await withTransaction(async client => {
            const current = await client.query('SELECT id, archived_at FROM pricing_plans WHERE id = $1 FOR UPDATE', [id]);
            if (!current.rowCount) throw Object.assign(new Error('Plan not found.'), { status: 404 });
            if (current.rows[0].archived_at) throw Object.assign(new Error('Restore this plan before editing it.'), { status: 409 });
            const names = Object.keys(updates);
            const values = names.map(field => updates[field]);
            values.push(id);
            const result = await client.query(`UPDATE pricing_plans SET ${names.map((field, index) => `${field} = $${index + 1}`).join(', ')}, updated_at = NOW()
                WHERE id = $${values.length} RETURNING *`, values);
            await lifecycleAudit(client, req, 'UPDATE_PLAN', 'pricing_plans', id, { fields: names, reason });
            return result.rows[0];
        });
        return res.status(200).json({ plan });
    } catch (err) {
        logger.error({ code: err.code || 'PLAN_UPDATE' }, '[ADMIN] Failed to update plan');
        if (err.code === '23505') return res.status(409).json({ error: 'A plan with that name already exists.' });
        return res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not update plan.' });
    }
}

async function deletePlan(req, res) {
    const id = Number(req.params.id);
    let reason;
    try {
        reason = requireReason(req.body?.reason);
        if (!Number.isSafeInteger(id) || id < 1) throw Object.assign(new Error('Invalid plan ID.'), { status: 400 });
    } catch (err) { return res.status(err.status || 400).json({ error: err.message }); }
    try {
        const result = await withTransaction(async client => {
            const current = await client.query('SELECT id, plan_name, archived_at FROM pricing_plans WHERE id = $1 FOR UPDATE', [id]);
            if (!current.rowCount) throw Object.assign(new Error('Plan not found.'), { status: 404 });
            const plan = current.rows[0];
            if (plan.archived_at) throw Object.assign(new Error('This plan is already archived.'), { status: 409 });
            requireConfirmation(req.body?.confirm, plan.plan_name);
            const usage = await client.query(`SELECT
                (SELECT COUNT(*) FROM subscriber_services WHERE plan_id = $1)::int AS services,
                (SELECT COUNT(*) FROM transactions WHERE plan_id = $1)::int AS transactions`, [id]);
            const counts = { services: Number(usage.rows[0].services), transactions: Number(usage.rows[0].transactions) };
            if (counts.services || counts.transactions) {
                await client.query('UPDATE pricing_plans SET is_active = FALSE, archived_at = NOW(), updated_at = NOW() WHERE id = $1', [id]);
                await lifecycleAudit(client, req, 'ARCHIVE_PLAN', 'pricing_plans', id, { reason, plan_name: plan.plan_name, usage: counts });
                return { deleted: false, archived: true, id };
            }
            await client.query('DELETE FROM pricing_plans WHERE id = $1', [id]);
            await lifecycleAudit(client, req, 'DELETE_PLAN', 'pricing_plans', id, { reason, plan_name: plan.plan_name });
            return { deleted: true, archived: false, id };
        });
        return res.json(result);
    } catch (err) {
        logger.error({ code: err.code || 'PLAN_DELETE' }, '[ADMIN] Failed to delete plan');
        return res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not remove plan.' });
    }
}

async function restorePlan(req, res) {
    const id = Number(req.params.id);
    let reason;
    try {
        reason = requireReason(req.body?.reason);
        if (!Number.isSafeInteger(id) || id < 1) throw Object.assign(new Error('Invalid plan ID.'), { status: 400 });
    } catch (err) { return res.status(err.status || 400).json({ error: err.message }); }
    try {
        const plan = await withTransaction(async client => {
            const current = await client.query('SELECT id, archived_at FROM pricing_plans WHERE id = $1 FOR UPDATE', [id]);
            if (!current.rowCount) throw Object.assign(new Error('Plan not found.'), { status: 404 });
            if (!current.rows[0].archived_at) throw Object.assign(new Error('This plan is not archived.'), { status: 409 });
            const result = await client.query('UPDATE pricing_plans SET archived_at = NULL, is_active = TRUE, updated_at = NOW() WHERE id = $1 RETURNING *', [id]);
            await lifecycleAudit(client, req, 'RESTORE_PLAN', 'pricing_plans', id, { reason });
            return result.rows[0];
        });
        return res.json({ plan });
    } catch (err) {
        logger.error({ code: err.code || 'PLAN_RESTORE' }, '[ADMIN] Failed to restore plan');
        return res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not restore plan.' });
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
    deletePlan,
    restorePlan,
    listTransactions,
    listProvisioningQueue,
};
