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

const PLAN_TYPES = ['HOTSPOT', 'PPPOE'];
const isBlank = value => value === undefined || value === null || value === '';
const positiveInt = (value, max = 2147483647) => Number.isSafeInteger(Number(value)) && Number(value) > 0 && Number(value) <= max ? Number(value) : null;

/**
 * POST /api/admin/plans
 * HOTSPOT plans define a voucher duration (session_duration_mins) and optional
 * data cap; PPPOE plans define a recurring billing_cycle_days and no voucher
 * duration or data cap.
 */
async function createPlan(req, res) {
    try {
        const body = req.body || {};
        const { plan_name, price_kes, speed_limit_up_down, is_active } = body;
        const plan_type = body.plan_type === undefined ? 'HOTSPOT' : body.plan_type;

        if (!PLAN_TYPES.includes(plan_type)) {
            return res.status(400).json({ error: 'plan_type must be HOTSPOT or PPPOE.' });
        }
        if (!plan_name || price_kes === undefined || !speed_limit_up_down) {
            return res.status(400).json({ error: 'plan_name, price_kes, and speed_limit_up_down are required.' });
        }

        let sessionDurationMins = null;
        let billingCycleDays = null;
        let dataCapBytes = null;
        if (plan_type === 'HOTSPOT') {
            if (!isBlank(body.billing_cycle_days)) return res.status(400).json({ error: 'billing_cycle_days applies only to PPPOE plans.' });
            sessionDurationMins = positiveInt(body.session_duration_mins, 43200);
            if (sessionDurationMins === null) return res.status(400).json({ error: 'Hotspot plans require session_duration_mins between 1 and 43200 (30 days).' });
            if (!isBlank(body.data_cap_bytes)) {
                dataCapBytes = Number(body.data_cap_bytes);
                if (!Number.isSafeInteger(dataCapBytes) || dataCapBytes < 0) return res.status(400).json({ error: 'data_cap_bytes must be a non-negative whole number of bytes, or blank.' });
            }
        } else {
            if (!isBlank(body.session_duration_mins)) return res.status(400).json({ error: 'session_duration_mins applies only to HOTSPOT plans.' });
            if (!isBlank(body.data_cap_bytes)) return res.status(400).json({ error: 'data_cap_bytes applies only to HOTSPOT plans.' });
            billingCycleDays = positiveInt(body.billing_cycle_days, 366);
            if (billingCycleDays === null) return res.status(400).json({ error: 'PPPoE plans require billing_cycle_days between 1 and 366.' });
        }

        let validityDays = null;
        if (!isBlank(body.validity_days)) {
            validityDays = positiveInt(body.validity_days);
            if (validityDays === null) return res.status(400).json({ error: 'validity_days must be a positive whole number or blank.' });
        }
        let bandwidthLimitKbps = null;
        if (!isBlank(body.bandwidth_limit_kbps)) {
            bandwidthLimitKbps = positiveInt(body.bandwidth_limit_kbps);
            if (bandwidthLimitKbps === null) return res.status(400).json({ error: 'bandwidth_limit_kbps must be a positive whole number or blank.' });
        }

        const result = await query(
            `INSERT INTO pricing_plans (plan_name, price_kes, speed_limit_up_down, plan_type, session_duration_mins, billing_cycle_days, data_cap_bytes, validity_days, bandwidth_limit_kbps, is_active)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
            [plan_name, price_kes, speed_limit_up_down, plan_type, sessionDurationMins, billingCycleDays,
                dataCapBytes, validityDays, bandwidthLimitKbps, is_active !== false]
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
        if (fields.plan_type !== undefined && fields.plan_type !== 'HOTSPOT' && fields.plan_type !== 'PPPOE') {
            throw Object.assign(new Error('plan_type must be HOTSPOT or PPPOE.'), { status: 400 });
        }
        if (fields.session_duration_mins !== undefined) {
            const mins = positiveInt(fields.session_duration_mins, 43200);
            if (mins === null) throw Object.assign(new Error('Session duration must be a positive whole number of minutes (up to 43200).'), { status: 400 });
            updates.session_duration_mins = mins;
        }
        if (fields.billing_cycle_days !== undefined) {
            const days = positiveInt(fields.billing_cycle_days, 366);
            if (days === null) throw Object.assign(new Error('Billing cycle must be a positive whole number of days (up to 366).'), { status: 400 });
            updates.billing_cycle_days = days;
        }
        if (fields.data_cap_bytes !== undefined) {
            if (fields.data_cap_bytes === null || fields.data_cap_bytes === '') updates.data_cap_bytes = null;
            else if (!Number.isSafeInteger(Number(fields.data_cap_bytes)) || Number(fields.data_cap_bytes) < 0) throw Object.assign(new Error('Data cap must be a non-negative whole number of bytes, or blank.'), { status: 400 });
            else updates.data_cap_bytes = Number(fields.data_cap_bytes);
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
        const plan = await withTransaction(async client => {
            const current = await client.query('SELECT id, plan_type, archived_at FROM pricing_plans WHERE id = $1 FOR UPDATE', [id]);
            if (!current.rowCount) throw Object.assign(new Error('Plan not found.'), { status: 404 });
            if (current.rows[0].archived_at) throw Object.assign(new Error('Restore this plan before editing it.'), { status: 409 });
            const planType = current.rows[0].plan_type || 'HOTSPOT';
            if (fields.plan_type !== undefined && fields.plan_type !== planType) {
                throw Object.assign(new Error('A plan type cannot be changed. Create a new plan of the other type instead.'), { status: 409 });
            }
            if (planType === 'PPPOE') {
                if ('session_duration_mins' in updates || 'data_cap_bytes' in updates) {
                    throw Object.assign(new Error('PPPoE plans use a billing cycle, not a voucher duration or data cap.'), { status: 400 });
                }
                if (updates.billing_cycle_days === undefined && 'billing_cycle_days' in fields && isBlank(fields.billing_cycle_days)) {
                    throw Object.assign(new Error('PPPoE plans require a billing cycle.'), { status: 400 });
                }
            } else if ('billing_cycle_days' in updates) {
                throw Object.assign(new Error('Hotspot packages use a duration, not a billing cycle.'), { status: 400 });
            }
            if (!Object.keys(updates).length) throw Object.assign(new Error('No valid fields provided to update.'), { status: 400 });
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
