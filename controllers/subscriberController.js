'use strict';
const { query, withTransaction } = require('../db');
const { normalizeKenyanPhone } = require('../utils/phoneNormalizer');
const logger = require('../utils/logger');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const text = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
function problem(message, status) { return Object.assign(new Error(message), { status }); }
function error(res, err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Reference already exists.' });
    logger.error({ err }, '[SUBSCRIBERS] Operation failed');
    return res.status(err.status || 500).json({ error: err.status ? err.message : 'Subscriber operation failed.' });
}
async function audit(client, req, action, type, id, details) {
    await client.query(`INSERT INTO admin_audit_log (admin_username, action, resource_type, resource_id, details_json, ip_address)
        VALUES ($1, $2, $3, $4, $5, $6)`, [req.admin.sub, action, type, id, JSON.stringify(details), req.ip]);
}
async function createSubscriber(req, res) {
    const { external_reference, display_name, email = null } = req.body || {};
    if (!text(external_reference, 100) || !text(display_name, 200) ||
        (email !== null && (typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)))) {
        return res.status(400).json({ error: 'Provide external_reference, display_name, phone, and an optional valid email.' });
    }
    let phone;
    try { phone = normalizeKenyanPhone(req.body.phone); }
    catch (_err) { return res.status(400).json({ error: 'Invalid subscriber phone.' }); }
    try {
        const subscriber = await withTransaction(async client => {
            const result = await client.query(`INSERT INTO subscribers (external_reference, display_name, phone, email)
                VALUES ($1, $2, $3, $4) RETURNING id, external_reference, display_name, phone, email, created_at`,
            [external_reference.trim(), display_name.trim(), phone, email]);
            await audit(client, req, 'CREATE_SUBSCRIBER', 'subscribers', result.rows[0].id, { external_reference: external_reference.trim() });
            return result.rows[0];
        });
        return res.status(201).json({ subscriber });
    } catch (err) { return error(res, err); }
}
async function listSubscribers(req, res) {
    const limit = Number(req.query.limit || 50);
    const offset = Number(req.query.offset || 0);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0) return res.status(400).json({ error: 'Invalid pagination.' });
    try {
        const result = await query(`SELECT id, external_reference, display_name, phone, email, created_at
            FROM subscribers ORDER BY created_at DESC, id LIMIT $1 OFFSET $2`, [limit, offset]);
        return res.json({ subscribers: result.rows });
    } catch (err) { return error(res, err); }
}
async function getSubscriber(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid subscriber ID.' });
    try {
        const subscriber = await query('SELECT id, external_reference, display_name, phone, email, created_at FROM subscribers WHERE id = $1', [req.params.id]);
        if (!subscriber.rowCount) return res.status(404).json({ error: 'Subscriber not found.' });
        const services = await query(`SELECT id, billing_account, service_reference, access_type, plan_id, status, created_at
            FROM subscriber_services WHERE subscriber_id = $1 ORDER BY created_at, id`, [req.params.id]);
        return res.json({ subscriber: subscriber.rows[0], services: services.rows });
    } catch (err) { return error(res, err); }
}
async function createService(req, res) {
    const { service_reference, access_type, plan_id } = req.body || {};
    if (!uuid.test(req.params.id) || !text(service_reference, 100) || !['HOTSPOT', 'PPPOE'].includes(access_type) || !Number.isSafeInteger(plan_id) || plan_id < 1 || plan_id > 2147483647) {
        return res.status(400).json({ error: 'Provide subscriber ID, service_reference, HOTSPOT or PPPOE access_type, and integer plan_id.' });
    }
    try {
        const service = await withTransaction(async client => {
            const subscriber = await client.query('SELECT id FROM subscribers WHERE id = $1 FOR SHARE', [req.params.id]);
            if (!subscriber.rowCount) throw problem('Subscriber not found.', 404);
            const plan = await client.query('SELECT id FROM pricing_plans WHERE id = $1 AND is_active = TRUE FOR SHARE', [plan_id]);
            if (!plan.rowCount) throw problem('An active plan is required.', 409);
            const result = await client.query(`INSERT INTO subscriber_services (subscriber_id, service_reference, access_type, plan_id)
                VALUES ($1, $2, $3, $4) RETURNING id, billing_account, subscriber_id, service_reference, access_type, plan_id, status, created_at`,
            [req.params.id, service_reference.trim(), access_type, plan_id]);
            await audit(client, req, 'CREATE_SERVICE', 'subscriber_services', result.rows[0].id, { subscriber_id: req.params.id, plan_id, access_type });
            return result.rows[0];
        });
        return res.status(201).json({ service });
    } catch (err) { return error(res, err); }
}
async function linkVoucher(req, res) {
    const { voucher_id, reason } = req.body || {};
    if (!uuid.test(req.params.id) || !uuid.test(voucher_id) || !text(reason, 1000) || reason.trim().length < 10) return res.status(400).json({ error: 'Valid service ID, voucher_id, and reason of 10–1000 characters required.' });
    try {
        const link = await withTransaction(async client => {
            const service = await client.query('SELECT id, access_type, plan_id FROM subscriber_services WHERE id = $1 FOR SHARE', [req.params.id]);
            if (!service.rowCount) throw problem('Service not found.', 404);
            if (service.rows[0].access_type !== 'HOTSPOT') throw problem('Only HOTSPOT services can link vouchers.', 409);
            const voucher = await client.query(`SELECT hu.id, hu.service_id, t.plan_id, t.status AS payment_status FROM hotspot_users hu
                LEFT JOIN transactions t ON t.id = hu.transaction_id WHERE hu.id = $1 FOR UPDATE OF hu`, [voucher_id]);
            if (!voucher.rowCount) throw problem('Voucher not found.', 404);
            const row = voucher.rows[0];
            if (row.service_id) throw problem('Voucher is already linked. Reassignment requires a separate workflow.', 409);
            if (row.payment_status !== 'SUCCESS') throw problem('Voucher must have a successful payment before linking.', 409);
            if (row.plan_id !== service.rows[0].plan_id) throw problem('Voucher payment plan must match the service plan.', 409);
            await client.query('UPDATE hotspot_users SET service_id = $1 WHERE id = $2', [req.params.id, voucher_id]);
            await audit(client, req, 'LINK_SERVICE_VOUCHER', 'hotspot_users', voucher_id, { service_id: req.params.id, reason: reason.trim() });
            return { voucher_id, service_id: req.params.id };
        });
        return res.json({ link });
    } catch (err) { return error(res, err); }
}
async function listServiceVouchers(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid service ID.' });
    try {
        const result = await query(`SELECT id, username, transaction_id, is_active, router_provisioned, expires_at, created_at
            FROM hotspot_users WHERE service_id = $1 ORDER BY created_at DESC LIMIT 100`, [req.params.id]);
        return res.json({ vouchers: result.rows });
    } catch (err) { return error(res, err); }
}
module.exports = { createSubscriber, listSubscribers, getSubscriber, createService, linkVoucher, listServiceVouchers };
