'use strict';
const crypto = require('crypto');
const { query, withTransaction } = require('../db');
const { encryptSecret } = require('../utils/crypto');
const { issueInvoiceWithClient } = require('../services/invoicing');
const { listForSubscriber } = require('../services/subscriberNotifications');
const { normalizeKenyanPhone } = require('../utils/phoneNormalizer');
const logger = require('../utils/logger');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCESS_TYPES = ['HOTSPOT', 'PPPOE'];
const AUTH_MODES = ['LOCAL', 'RADIUS'];
const text = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const optionalText = (value, max) => value === undefined || value === null || value === ''
    ? null
    : (text(value, max) ? value.trim() : undefined);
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
function kesToMinor(value) {
    const textValue = typeof value === 'number' ? value.toFixed(2) : String(value);
    if (!/^\d{1,10}(\.\d{1,2})?$/.test(textValue)) throw problem('Plan price is outside the supported range.', 409);
    const [whole, fraction = ''] = textValue.split('.');
    return (BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'))).toString();
}
function onboardingInput(body) {
    // Onboarding is opt-in: without plan_id the endpoint behaves exactly as
    // before and creates a contact only, preserving existing clients.
    if (body.plan_id === undefined || body.plan_id === null || body.plan_id === '') return null;
    const planId = Number(body.plan_id);
    if (!Number.isSafeInteger(planId) || planId < 1 || planId > 2147483647 || !ACCESS_TYPES.includes(body.access_type)) {
        throw problem('A valid plan_id and HOTSPOT or PPPOE access_type are required to onboard a service.', 400);
    }
    const serviceReference = optionalText(body.service_reference, 100);
    if (serviceReference === undefined) throw problem('Invalid service reference.', 400);
    let network = null;
    if (body.access_type === 'PPPOE') {
        const nasId = body.nas_id;
        const password = typeof body.password === 'string' ? body.password : '';
        const wantsNetwork = (nasId !== undefined && nasId !== null && nasId !== '') || password.length > 0;
        if (wantsNetwork) {
            if (!uuid.test(nasId) || password.length === 0 || password.length > 128) {
                throw problem('A valid nas_id and PPPoE password are required to configure the router now.', 400);
            }
            const profileName = optionalText(body.profile_name, 100);
            if (profileName === undefined) throw problem('Invalid PPP profile name.', 400);
            const authMode = body.auth_mode || 'LOCAL';
            if (!AUTH_MODES.includes(authMode)) throw problem('auth_mode must be LOCAL or RADIUS.', 400);
            network = { nasId, password, profileName, authMode };
        }
    }
    let billing = null;
    const autoBilling = body.billing_enabled === true || body.billing_enabled === 'true';
    if (autoBilling) {
        if (!network) throw problem('Configure the router and PPPoE password before enabling automatic billing.', 400);
        const cycleDays = body.cycle_days === undefined || body.cycle_days === '' ? 30 : Number(body.cycle_days);
        const taxBps = body.tax_bps === undefined || body.tax_bps === '' ? 0 : Number(body.tax_bps);
        const restrictedProfile = optionalText(body.restricted_profile, 100);
        const restrictedRate = body.restricted_rate || '128k/128k';
        const depletionAction = body.depletion_action === undefined || body.depletion_action === '' ? 'RESTRICT' : body.depletion_action;
        const reviewed = body.network_reviewed === true || body.network_reviewed === 'true';
        if (restrictedProfile === undefined || !Number.isInteger(cycleDays) || cycleDays < 1 || cycleDays > 366 ||
            !Number.isInteger(taxBps) || taxBps < 0 || taxBps > 10000 ||
            !/^\d+[kKmMgG]?\/\d+[kKmMgG]?$/.test(restrictedRate) || !['RESTRICT', 'DISCONNECT'].includes(depletionAction) || !reviewed) {
            throw problem('Confirm the restricted renewal profile is configured and provide valid cycle days, tax rate, restricted rate and depletion action.', 400);
        }
        billing = { enabled: true, cycleDays, taxBps, restrictedProfile: restrictedProfile || 'billing-renewal', restrictedRate, depletionAction };
    }
    const connectNow = body.connect_now === true || body.connect_now === 'true';
    if (connectNow && !network) throw problem('Configure the router and PPPoE password before connecting the service now.', 400);
    return {
        planId,
        accessType: body.access_type,
        serviceReference: serviceReference || 'SRV-' + crypto.randomBytes(6).toString('hex'),
        network,
        billing,
        connectNow,
    };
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
    let onboarding;
    try { onboarding = onboardingInput(req.body || {}); }
    catch (err) { return error(res, err); }
    try {
        const result = await withTransaction(async client => {
            const subscriberResult = await client.query(`INSERT INTO subscribers (external_reference, display_name, phone, email)
                VALUES ($1, $2, $3, $4) RETURNING id, external_reference, display_name, phone, email, created_at`,
            [external_reference.trim(), display_name.trim(), phone, email]);
            const subscriber = subscriberResult.rows[0];
            await audit(client, req, 'CREATE_SUBSCRIBER', 'subscribers', subscriber.id, onboarding
                ? { external_reference: external_reference.trim(), plan_id: onboarding.planId, access_type: onboarding.accessType }
                : { external_reference: external_reference.trim() });
            if (!onboarding) return { subscriber };

            const plan = await client.query('SELECT id, plan_name, speed_limit_up_down, price_kes FROM pricing_plans WHERE id = $1 AND is_active = TRUE FOR SHARE', [onboarding.planId]);
            if (!plan.rowCount) throw problem('An active plan is required.', 409);
            const serviceResult = await client.query(`INSERT INTO subscriber_services (subscriber_id, service_reference, access_type, plan_id)
                VALUES ($1, $2, $3, $4) RETURNING id, billing_account, subscriber_id, service_reference, access_type, plan_id, status, created_at`,
            [subscriber.id, onboarding.serviceReference, onboarding.accessType, onboarding.planId]);
            const service = serviceResult.rows[0];
            await audit(client, req, 'CREATE_SERVICE', 'subscriber_services', service.id, {
                subscriber_id: subscriber.id, plan_id: onboarding.planId, access_type: onboarding.accessType,
                billing_account: service.billing_account, source: 'SUBSCRIBER_ONBOARDING',
            });

            let network = null;
            if (onboarding.network) {
                const nas = await client.query('SELECT id, radius_enabled FROM network_access_servers WHERE id = $1 FOR SHARE', [onboarding.network.nasId]);
                if (!nas.rowCount) throw problem('Router not found.', 404);
                if (onboarding.network.authMode === 'RADIUS' && !nas.rows[0].radius_enabled) throw problem('Enable the NAS RADIUS binding first.', 409);
                // The permanent PayBill account is the PPPoE username by design.
                const username = service.billing_account;
                const profileName = onboarding.network.profileName || plan.rows[0].plan_name;
                await client.query(`INSERT INTO service_network_configs (service_id, nas_id, username, encrypted_password, profile_name, expected_rate, auth_mode)
                    VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                [service.id, onboarding.network.nasId, username, encryptSecret(onboarding.network.password),
                    profileName, plan.rows[0].speed_limit_up_down, onboarding.network.authMode]);
                await audit(client, req, 'CONFIGURE_PPPOE', 'subscriber_services', service.id, {
                    nas_id: onboarding.network.nasId, username, profile_name: profileName,
                    auth_mode: onboarding.network.authMode, source: 'SUBSCRIBER_ONBOARDING',
                });
                network = { nas_id: onboarding.network.nasId, username, profile_name: profileName, auth_mode: onboarding.network.authMode };
            }

            if (onboarding.billing) {
                await client.query(`INSERT INTO service_billing_policies (service_id, enabled, cycle_days, tax_bps, restricted_profile, restricted_rate, depletion_action)
                    VALUES ($1, TRUE, $2, $3, $4, $5, $6)`,
                [service.id, onboarding.billing.cycleDays, onboarding.billing.taxBps,
                    onboarding.billing.restrictedProfile, onboarding.billing.restrictedRate, onboarding.billing.depletionAction]);
                await audit(client, req, 'SET_SERVICE_BILLING_POLICY', 'subscriber_services', service.id, {
                    ...onboarding.billing, source: 'SUBSCRIBER_ONBOARDING',
                });
            }

            // The plan price is the amount owed. Issue the first invoice in the
            // same transaction so the subscriber never exists without a bill.
            let invoice = null;
            const subtotal = kesToMinor(plan.rows[0].price_kes);
            if (onboarding.accessType === 'PPPOE' && BigInt(subtotal) > 0n) {
                const cycle = onboarding.billing ? onboarding.billing.cycleDays : 30;
                const dates = await client.query(`SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Nairobi')::date::text AS today,
                    ((CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Nairobi')::date + $1::int)::text AS ends`, [cycle]);
                const issued = await issueInvoiceWithClient(client, {
                    service_id: service.id,
                    request_key: 'onboard:' + service.id,
                    description: plan.rows[0].plan_name + ' subscription',
                    period_start: dates.rows[0].today,
                    period_end: dates.rows[0].ends,
                    due_date: dates.rows[0].today,
                    subtotal_minor: subtotal,
                    tax_bps: onboarding.billing ? onboarding.billing.taxBps : 0,
                }, req.admin.sub, req.ip);
                invoice = issued.invoice;
            }
            // Optional immediate activation. With automatic billing on, the first
            // invoice is already due, so start in the depleted state instead of
            // briefly granting unpaid access.
            let job = null;
            if (onboarding.connectNow) {
                const targetMode = !onboarding.billing ? 'PAID'
                    : onboarding.billing.depletionAction === 'DISCONNECT' ? 'DISCONNECTED' : 'RESTRICTED';
                const operation = targetMode === 'PAID' ? 'ENABLE' : targetMode === 'RESTRICTED' ? 'RESTRICT' : 'DISABLE';
                job = (await client.query(`INSERT INTO service_network_jobs (service_id, operation, target_mode)
                    VALUES ($1, $2, $3) RETURNING id, operation, target_mode, status`,
                [service.id, operation, targetMode])).rows[0];
                service.status = targetMode === 'PAID' ? 'PROVISIONING' : 'SUSPEND_PENDING';
                await client.query('UPDATE subscriber_services SET status = $1 WHERE id = $2', [service.status, service.id]);
                await audit(client, req, 'QUEUE_SERVICE_NETWORK', 'subscriber_services', service.id, {
                    job_id: job.id, operation, target_mode: targetMode, source: 'SUBSCRIBER_ONBOARDING',
                });
            }
            return { subscriber, service, network, invoice, billing: onboarding.billing, job };
        });
        return res.status(201).json(result);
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
        const services = await query(`SELECT s.id, s.billing_account, s.service_reference, s.access_type, s.plan_id,
                p.plan_name, p.price_kes, p.speed_limit_up_down, s.status, s.created_at,
                c.username AS pppoe_username, COALESCE(b.enabled, FALSE) AS auto_billing,
                COALESCE(b.applied_mode, 'UNKNOWN') AS access_mode,
                COALESCE(b.manual_hold, FALSE) AS manual_hold,
                COALESCE(b.admin_disabled, FALSE) AS admin_disabled,
                j.operation AS last_job_operation, j.status AS last_job_status,
                j.last_error AS last_job_error, j.created_at AS last_job_at,
                (SELECT COALESCE(SUM(i.outstanding_minor), 0)::text FROM billing_invoice_balances i WHERE i.service_id = s.id) AS outstanding_minor,
                (SELECT MAX(i.period_end)::text FROM billing_invoice_balances i WHERE i.service_id = s.id AND i.outstanding_minor = 0) AS covered_until
            FROM subscriber_services s
            JOIN pricing_plans p ON p.id = s.plan_id
            LEFT JOIN service_network_configs c ON c.service_id = s.id
            LEFT JOIN service_billing_policies b ON b.service_id = s.id
            LEFT JOIN LATERAL (SELECT operation, status, last_error, created_at FROM service_network_jobs
                WHERE service_id = s.id ORDER BY created_at DESC, id DESC LIMIT 1) j ON TRUE
            WHERE s.subscriber_id = $1 ORDER BY s.created_at, s.id`, [req.params.id]);
        return res.json({ subscriber: subscriber.rows[0], services: services.rows });
    } catch (err) { return error(res, err); }
}
async function notifications(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid subscriber ID.' });
    const limit = Number(req.query.limit || 50), offset = Number(req.query.offset || 0);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0) return res.status(400).json({ error: 'Invalid pagination.' });
    try {
        const rows = await listForSubscriber(req.params.id, limit, offset);
        return res.json({ notifications: rows });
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
module.exports = { createSubscriber, listSubscribers, getSubscriber, notifications, createService, linkVoucher, listServiceVouchers };
