'use strict';
const crypto = require('crypto');
const net = require('net');
const { query, withTransaction } = require('../db');
const { encryptSecret } = require('../utils/crypto');
const { issueInvoiceWithClient } = require('../services/invoicing');
const { listForSubscriber } = require('../services/subscriberNotifications');
const { normalizeKenyanPhone } = require('../utils/phoneNormalizer');
const { requireReason, requireConfirmation, audit: lifecycleAudit } = require('../utils/recordManagement');
const logger = require('../utils/logger');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCESS_TYPES = ['HOTSPOT', 'PPPOE'];
const AUTH_MODES = ['LOCAL', 'RADIUS'];
const CUSTOMER_STATUSES = ['ACTIVE', 'INACTIVE', 'EXPIRED'];
const text = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const optionalText = (value, max) => value === undefined || value === null || value === ''
    ? null
    : (text(value, max) ? value.trim() : undefined);
const customerStatus = value => value === undefined || value === null || value === ''
    ? 'ACTIVE'
    : (CUSTOMER_STATUSES.includes(value) ? value : undefined);
const dateOnly = value => value === undefined || value === null || value === ''
    ? null
    : (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value + 'T00:00:00.000Z')) ? value : undefined);
const optionalIp = value => value === undefined || value === null || value === ''
    ? null
    : (typeof value === 'string' && net.isIP(value.trim()) ? value.trim() : undefined);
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
    const body = req.body || {};
    const { external_reference, display_name, email = null } = body;
    if (!text(external_reference, 100) || !text(display_name, 200) ||
        (email !== null && (typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)))) {
        return res.status(400).json({ error: 'Provide external_reference, display_name, phone, and an optional valid email.' });
    }
    const profile = {
        address_line1: optionalText(body.address_line1, 200),
        address_line2: optionalText(body.address_line2, 200),
        city: optionalText(body.city, 100),
        county: optionalText(body.county, 100),
        postal_code: optionalText(body.postal_code, 20),
        status: customerStatus(body.status),
        join_date: dateOnly(body.join_date) || new Date().toISOString().slice(0, 10),
    };
    if (Object.values(profile).some(value => value === undefined)) {
        return res.status(400).json({ error: 'Provide a valid address, ACTIVE/INACTIVE/EXPIRED status, and YYYY-MM-DD join_date.' });
    }
    let phone;
    try { phone = normalizeKenyanPhone(body.phone); }
    catch (_err) { return res.status(400).json({ error: 'Invalid subscriber phone.' }); }
    let onboarding;
    try { onboarding = onboardingInput(body); }
    catch (err) { return error(res, err); }
    try {
        const result = await withTransaction(async client => {
            const subscriberResult = await client.query(`INSERT INTO subscribers
                    (external_reference, display_name, phone, email, address_line1, address_line2, city, county, postal_code, status, join_date)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
                RETURNING id, external_reference, display_name, phone, email, address_line1, address_line2, city, county,
                    postal_code, status, join_date, created_at`,
            [external_reference.trim(), display_name.trim(), phone, email, profile.address_line1, profile.address_line2,
                profile.city, profile.county, profile.postal_code, profile.status, profile.join_date]);
            const subscriber = subscriberResult.rows[0];
            await audit(client, req, 'CREATE_SUBSCRIBER', 'subscribers', subscriber.id, onboarding
                ? { external_reference: external_reference.trim(), plan_id: onboarding.planId, access_type: onboarding.accessType }
                : { external_reference: external_reference.trim() });
            if (!onboarding) return { subscriber };

            const plan = await client.query('SELECT id, plan_name, speed_limit_up_down, price_kes, billing_cycle_days FROM pricing_plans WHERE id = $1 AND plan_type = $2 AND is_active = TRUE AND archived_at IS NULL FOR SHARE', [onboarding.planId, onboarding.accessType]);
            if (!plan.rowCount) throw problem('An active plan matching the access type is required.', 409);
            if (onboarding.billing && (body.cycle_days === undefined || body.cycle_days === '') && plan.rows[0].billing_cycle_days) {
                onboarding.billing.cycleDays = plan.rows[0].billing_cycle_days;
            }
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
    const includeArchived = req.query.include_archived === 'true';
    try {
        const result = await query(`SELECT id, external_reference, display_name, phone, email, address_line1, address_line2,
                city, county, postal_code, status, join_date, archived_at, created_at
            FROM subscribers ${includeArchived ? '' : 'WHERE archived_at IS NULL'}
            ORDER BY created_at DESC, id LIMIT $1 OFFSET $2`, [limit, offset]);
        return res.json({ subscribers: result.rows });
    } catch (err) { return error(res, err); }
}
async function getSubscriber(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid subscriber ID.' });
    try {
        const subscriber = await query(`SELECT id, external_reference, display_name, phone, email, address_line1, address_line2,
            city, county, postal_code, status, join_date, archived_at, created_at FROM subscribers WHERE id = $1`, [req.params.id]);
        if (!subscriber.rowCount) return res.status(404).json({ error: 'Subscriber not found.' });
        const services = await query(`SELECT s.id, s.billing_account, s.service_reference, s.access_type, s.plan_id,
                s.archived_at,
                p.plan_name, p.price_kes, p.speed_limit_up_down, p.validity_days, p.bandwidth_limit_kbps,
                s.connection_type, s.ip_address::text AS ip_address, s.expire_date::text AS expire_date,
                s.status, s.created_at,
                c.username AS pppoe_username,
                COALESCE(b.enabled, FALSE) AS auto_billing,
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
    const body = req.body || {};
    const { service_reference, access_type, plan_id } = body;
    if (!uuid.test(req.params.id) || !text(service_reference, 100) || !['HOTSPOT', 'PPPOE'].includes(access_type) || !Number.isSafeInteger(plan_id) || plan_id < 1 || plan_id > 2147483647) {
        return res.status(400).json({ error: 'Provide subscriber ID, service_reference, HOTSPOT or PPPOE access_type, and integer plan_id.' });
    }
    const ip_address = optionalIp(body.ip_address);
    const expire_date = dateOnly(body.expire_date);
    if (ip_address === undefined || expire_date === undefined) {
        return res.status(400).json({ error: 'Provide a valid IPv4/IPv6 ip_address and YYYY-MM-DD expire_date.' });
    }
    try {
        const service = await withTransaction(async client => {
            const subscriber = await client.query('SELECT id, archived_at FROM subscribers WHERE id = $1 FOR SHARE', [req.params.id]);
            if (!subscriber.rowCount) throw problem('Subscriber not found.', 404);
            if (subscriber.rows[0].archived_at) throw problem('Restore the subscriber before adding a service.', 409);
            const plan = await client.query('SELECT id FROM pricing_plans WHERE id = $1 AND plan_type = $2 AND is_active = TRUE AND archived_at IS NULL FOR SHARE', [plan_id, access_type]);
            if (!plan.rowCount) throw problem('An active plan matching the access type is required.', 409);
            const result = await client.query(`INSERT INTO subscriber_services
                    (subscriber_id, service_reference, access_type, plan_id, ip_address, expire_date)
                VALUES ($1, $2, $3, $4, $5, $6)
                RETURNING id, billing_account, subscriber_id, service_reference, access_type, connection_type,
                    plan_id, ip_address::text AS ip_address, expire_date::text AS expire_date, status, created_at`,
            [req.params.id, service_reference.trim(), access_type, plan_id, ip_address, expire_date]);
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
            const service = await client.query('SELECT id, access_type, plan_id, archived_at FROM subscriber_services WHERE id = $1 FOR SHARE', [req.params.id]);
            if (!service.rowCount) throw problem('Service not found.', 404);
            if (service.rows[0].archived_at) throw problem('Restore the service before linking vouchers.', 409);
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
        const result = await query(`SELECT id, username, transaction_id, is_active, router_provisioned, revoked_at, revoke_reason, expires_at, created_at
            FROM hotspot_users WHERE service_id = $1 ORDER BY created_at DESC LIMIT 100`, [req.params.id]);
        return res.json({ vouchers: result.rows });
    } catch (err) { return error(res, err); }
}

async function updateSubscriber(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid subscriber ID.' });
    const body = req.body || {};
    let reason;
    const updates = {};
    try {
        reason = requireReason(body.reason);
        if (body.display_name !== undefined) {
            if (!text(body.display_name, 200)) throw problem('Display name is required.', 400);
            updates.display_name = body.display_name.trim();
        }
        if (body.external_reference !== undefined) {
            if (!text(body.external_reference, 100)) throw problem('Customer reference is required.', 400);
            updates.external_reference = body.external_reference.trim();
        }
        if (body.phone !== undefined) {
            try { updates.phone = normalizeKenyanPhone(body.phone); }
            catch (_err) { throw problem('Invalid subscriber phone.', 400); }
        }
        if (body.email !== undefined) {
            if (body.email === null || body.email === '') updates.email = null;
            else if (typeof body.email !== 'string' || body.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) throw problem('Enter a valid email address or leave it blank.', 400);
            else updates.email = body.email;
        }
        for (const field of ['address_line1', 'address_line2', 'city', 'county', 'postal_code']) {
            if (body[field] === undefined) continue;
            const value = optionalText(body[field], field === 'address_line1' || field === 'address_line2' ? 200 : field === 'postal_code' ? 20 : 100);
            if (value === undefined) throw problem(`Enter a valid ${field.replace('_', ' ')} or leave it blank.`, 400);
            updates[field] = value;
        }
        if (body.status !== undefined) {
            const status = customerStatus(body.status);
            if (status === undefined) throw problem('Status must be ACTIVE, INACTIVE or EXPIRED.', 400);
            updates.status = status;
        }
        if (body.join_date !== undefined) {
            const joinDate = dateOnly(body.join_date);
            if (joinDate === undefined) throw problem('join_date must be YYYY-MM-DD or blank.', 400);
            updates.join_date = joinDate || new Date().toISOString().slice(0, 10);
        }
        if (!Object.keys(updates).length) throw problem('Provide at least one customer field to update.', 400);
    } catch (err) { return error(res, err); }
    try {
        const subscriber = await withTransaction(async client => {
            const current = await client.query('SELECT id, archived_at FROM subscribers WHERE id = $1 FOR UPDATE', [req.params.id]);
            if (!current.rowCount) throw problem('Subscriber not found.', 404);
            if (current.rows[0].archived_at) throw problem('Restore this subscriber before editing it.', 409);
            const fields = Object.keys(updates);
            const values = fields.map(field => updates[field]);
            values.push(req.params.id);
            const result = await client.query(`UPDATE subscribers SET ${fields.map((field, index) => `${field} = $${index + 1}`).join(', ')}, updated_at = NOW()
                WHERE id = $${values.length} RETURNING id, external_reference, display_name, phone, email,
                    address_line1, address_line2, city, county, postal_code, status, join_date, archived_at, created_at`, values);
            await lifecycleAudit(client, req, 'UPDATE_SUBSCRIBER', 'subscribers', req.params.id, { fields, reason });
            return result.rows[0];
        });
        return res.json({ subscriber });
    } catch (err) { return error(res, err); }
}

async function deleteSubscriber(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid subscriber ID.' });
    let reason;
    try { reason = requireReason(req.body?.reason); } catch (err) { return error(res, err); }
    try {
        const result = await withTransaction(async client => {
            const current = await client.query('SELECT id, external_reference, display_name, archived_at FROM subscribers WHERE id = $1 FOR UPDATE', [req.params.id]);
            if (!current.rowCount) throw problem('Subscriber not found.', 404);
            const subscriber = current.rows[0];
            if (subscriber.archived_at) throw problem('This subscriber is already archived.', 409);
            const typed = typeof req.body?.confirm === 'string' ? req.body.confirm.trim() : '';
            if (!typed || (typed !== subscriber.external_reference.trim() && typed !== subscriber.display_name.trim())) {
                throw problem('Type the customer reference or full name exactly to confirm.', 400);
            }
            const services = await client.query('SELECT id, archived_at FROM subscriber_services WHERE subscriber_id = $1', [req.params.id]);
            if (services.rows.some(service => !service.archived_at)) throw problem('Archive every service before archiving this subscriber.', 409);
            const receipts = await client.query('SELECT 1 FROM billing_receipts WHERE subscriber_id = $1 LIMIT 1', [req.params.id]);
            const notifications = await client.query('SELECT 1 FROM subscriber_notifications WHERE subscriber_id = $1 LIMIT 1', [req.params.id]);
            if (!services.rowCount && !receipts.rowCount && !notifications.rowCount) {
                await client.query('DELETE FROM subscribers WHERE id = $1', [req.params.id]);
                await lifecycleAudit(client, req, 'DELETE_SUBSCRIBER', 'subscribers', req.params.id, { reason, external_reference: subscriber.external_reference });
                return { deleted: true, archived: false, id: req.params.id };
            }
            await client.query('UPDATE subscribers SET archived_at = NOW(), updated_at = NOW() WHERE id = $1', [req.params.id]);
            await lifecycleAudit(client, req, 'ARCHIVE_SUBSCRIBER', 'subscribers', req.params.id, {
                reason, services: services.rowCount, receipts: receipts.rowCount > 0, notifications: notifications.rowCount > 0,
            });
            return { deleted: false, archived: true, id: req.params.id };
        });
        return res.json(result);
    } catch (err) { return error(res, err); }
}

async function restoreSubscriber(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid subscriber ID.' });
    let reason;
    try { reason = requireReason(req.body?.reason); } catch (err) { return error(res, err); }
    try {
        const subscriber = await withTransaction(async client => {
            const current = await client.query('SELECT id, archived_at FROM subscribers WHERE id = $1 FOR UPDATE', [req.params.id]);
            if (!current.rowCount) throw problem('Subscriber not found.', 404);
            if (!current.rows[0].archived_at) throw problem('This subscriber is not archived.', 409);
            const result = await client.query('UPDATE subscribers SET archived_at = NULL, updated_at = NOW() WHERE id = $1 RETURNING id, external_reference, display_name, phone, email, archived_at, created_at', [req.params.id]);
            await lifecycleAudit(client, req, 'RESTORE_SUBSCRIBER', 'subscribers', req.params.id, { reason });
            return result.rows[0];
        });
        return res.json({ subscriber });
    } catch (err) { return error(res, err); }
}

async function updateService(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid service ID.' });
    const body = req.body || {};
    let reason;
    const updates = {};
    try {
        reason = requireReason(body.reason);
        if (body.service_reference !== undefined) {
            if (!text(body.service_reference, 100)) throw problem('Service reference is required.', 400);
            updates.service_reference = body.service_reference.trim();
        }
        if (body.plan_id !== undefined) {
            if (!Number.isSafeInteger(body.plan_id) || body.plan_id < 1 || body.plan_id > 2147483647) throw problem('Choose a valid plan.', 400);
            updates.plan_id = body.plan_id;
        }
        if (body.ip_address !== undefined) {
            const ip = optionalIp(body.ip_address);
            if (ip === undefined) throw problem('Provide a valid ip_address or leave it blank.', 400);
            updates.ip_address = ip;
        }
        if (body.expire_date !== undefined) {
            const expiry = dateOnly(body.expire_date);
            if (expiry === undefined) throw problem('expire_date must be YYYY-MM-DD or blank.', 400);
            updates.expire_date = expiry;
        }
        if (!Object.keys(updates).length) throw problem('Provide a service reference, plan, IP address or expiry date to update.', 400);
    } catch (err) { return error(res, err); }
    try {
        const service = await withTransaction(async client => {
            const current = await client.query('SELECT id, service_reference, access_type, plan_id, archived_at FROM subscriber_services WHERE id = $1 FOR UPDATE', [req.params.id]);
            if (!current.rowCount) throw problem('Service not found.', 404);
            if (current.rows[0].archived_at) throw problem('Restore this service before editing it.', 409);
            if (updates.plan_id !== undefined && updates.plan_id !== current.rows[0].plan_id) {
                const plan = await client.query('SELECT id, speed_limit_up_down FROM pricing_plans WHERE id = $1 AND plan_type = $2 AND is_active = TRUE AND archived_at IS NULL FOR SHARE', [updates.plan_id, current.rows[0].access_type]);
                if (!plan.rowCount) throw problem('Choose an active plan matching the service access type.', 409);
                await client.query('UPDATE service_network_configs SET expected_rate = $1 WHERE service_id = $2', [plan.rows[0].speed_limit_up_down, req.params.id]);
            }
            const fields = Object.keys(updates);
            const values = fields.map(field => updates[field]);
            values.push(req.params.id);
            const result = await client.query(`UPDATE subscriber_services SET ${fields.map((field, index) => `${field} = $${index + 1}`).join(', ')}
                WHERE id = $${values.length} RETURNING id, billing_account, subscriber_id, service_reference, access_type,
                    connection_type, plan_id, ip_address::text AS ip_address, expire_date::text AS expire_date,
                    status, archived_at, created_at`, values);
            await lifecycleAudit(client, req, 'UPDATE_SERVICE', 'subscriber_services', req.params.id, {
                fields, reason, previous_plan_id: current.rows[0].plan_id, plan_id: updates.plan_id,
            });
            return result.rows[0];
        });
        return res.json({ service });
    } catch (err) { return error(res, err); }
}

async function deleteService(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid service ID.' });
    let reason;
    try { reason = requireReason(req.body?.reason); } catch (err) { return error(res, err); }
    try {
        const result = await withTransaction(async client => {
            const current = await client.query(`SELECT s.id, s.service_reference, s.billing_account, s.status, s.archived_at,
                    b.applied_mode, b.enabled AS billing_enabled
                FROM subscriber_services s LEFT JOIN service_billing_policies b ON b.service_id = s.id
                WHERE s.id = $1 FOR UPDATE OF s`, [req.params.id]);
            if (!current.rowCount) throw problem('Service not found.', 404);
            const service = current.rows[0];
            if (service.archived_at) throw problem('This service is already archived.', 409);
            const typed = typeof req.body?.confirm === 'string' ? req.body.confirm.trim() : '';
            if (!typed || (typed !== service.service_reference.trim() && typed !== service.billing_account.trim())) {
                throw problem('Type the service reference or permanent account exactly to confirm.', 400);
            }
            const pending = await client.query("SELECT 1 FROM service_network_jobs WHERE service_id = $1 AND status = 'PENDING' LIMIT 1", [req.params.id]);
            if (pending.rowCount) throw problem('Wait for the pending router job before removing this service.', 409);
            const history = await client.query(`SELECT
                (SELECT COUNT(*) FROM billing_invoices WHERE service_id = $1)::int AS invoices,
                (SELECT COUNT(*) FROM billing_dunning_notices WHERE service_id = $1)::int AS dunning,
                (SELECT COUNT(*) FROM subscriber_notifications WHERE service_id = $1)::int AS notifications,
                (SELECT COUNT(*) FROM service_network_jobs WHERE service_id = $1)::int AS jobs,
                (SELECT COUNT(*) FROM hotspot_users WHERE service_id = $1)::int AS vouchers,
                (SELECT COUNT(*) FROM transactions WHERE service_id = $1)::int AS transactions,
                (SELECT COUNT(*) FROM radius_accounting_events WHERE service_id = $1)::int AS radius_events,
                (SELECT COUNT(*) FROM radius_sessions WHERE service_id = $1)::int AS radius_sessions,
                (SELECT COUNT(*) FROM radius_login_reservations WHERE service_id = $1)::int AS reservations,
                (SELECT COUNT(*) FROM radius_fraud_alerts WHERE service_id = $1)::int AS fraud,
                (SELECT COUNT(*) FROM radius_nas_events WHERE service_id = $1)::int AS nas_events,
                (SELECT COUNT(*) FROM platform.cpe_devices WHERE service_id = $1)::int AS cpe_devices`, [req.params.id]);
            const counts = Object.fromEntries(Object.entries(history.rows[0] || {}).map(([key, value]) => [key, Number(value)]));
            const used = Object.values(counts).some(value => value > 0);
            if (!used && service.status === 'DRAFT') {
                await client.query('DELETE FROM service_billing_policies WHERE service_id = $1', [req.params.id]);
                await client.query('DELETE FROM service_network_configs WHERE service_id = $1', [req.params.id]);
                await client.query('DELETE FROM subscriber_services WHERE id = $1', [req.params.id]);
                await lifecycleAudit(client, req, 'DELETE_SERVICE', 'subscriber_services', req.params.id, {
                    reason, service_reference: service.service_reference, billing_account: service.billing_account,
                });
                return { deleted: true, archived: false, id: req.params.id };
            }
            if (['RESTRICTED', 'DISCONNECTED'].includes(service.applied_mode)) {
                throw problem('Restore paid access or manually suspend before archiving this service.', 409);
            }
            await client.query('UPDATE subscriber_services SET archived_at = NOW() WHERE id = $1', [req.params.id]);
            await client.query('UPDATE service_billing_policies SET enabled = FALSE, updated_at = NOW() WHERE service_id = $1', [req.params.id]);
            await lifecycleAudit(client, req, 'ARCHIVE_SERVICE', 'subscriber_services', req.params.id, {
                reason, service_reference: service.service_reference, billing_account: service.billing_account,
                billing_disabled: Boolean(service.billing_enabled), history: counts,
            });
            return { deleted: false, archived: true, id: req.params.id };
        });
        return res.json(result);
    } catch (err) { return error(res, err); }
}

async function restoreService(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid service ID.' });
    let reason;
    try { reason = requireReason(req.body?.reason); } catch (err) { return error(res, err); }
    try {
        const service = await withTransaction(async client => {
            const current = await client.query(`SELECT s.id, s.archived_at, sub.archived_at AS subscriber_archived
                FROM subscriber_services s JOIN subscribers sub ON sub.id = s.subscriber_id
                WHERE s.id = $1 FOR UPDATE OF s`, [req.params.id]);
            if (!current.rowCount) throw problem('Service not found.', 404);
            if (!current.rows[0].archived_at) throw problem('This service is not archived.', 409);
            if (current.rows[0].subscriber_archived) throw problem('Restore the subscriber before restoring this service.', 409);
            const result = await client.query(`UPDATE subscriber_services SET archived_at = NULL WHERE id = $1
                RETURNING id, billing_account, subscriber_id, service_reference, access_type, plan_id, status, archived_at, created_at`, [req.params.id]);
            await lifecycleAudit(client, req, 'RESTORE_SERVICE', 'subscriber_services', req.params.id, { reason });
            return result.rows[0];
        });
        return res.json({ service });
    } catch (err) { return error(res, err); }
}

async function revokeVoucher(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid voucher ID.' });
    let reason;
    try { reason = requireReason(req.body?.reason); } catch (err) { return error(res, err); }
    try {
        const result = await withTransaction(async client => {
            const current = await client.query('SELECT id, username, is_active, router_provisioned, revoked_at FROM hotspot_users WHERE id = $1 FOR UPDATE', [req.params.id]);
            if (!current.rowCount) throw problem('Voucher not found.', 404);
            const voucher = current.rows[0];
            if (voucher.revoked_at) throw problem('This voucher is already revoked.', 409);
            requireConfirmation(req.body?.confirm, voucher.username);
            await client.query(`UPDATE hotspot_users SET is_active = FALSE, disabled_at = NOW(), revoked_at = NOW(),
                revoke_reason = $1, updated_at = NOW() WHERE id = $2`, [reason, req.params.id]);
            let queued = false;
            if (voucher.router_provisioned) {
                const pending = await client.query(`SELECT 1 FROM provisioning_queue
                    WHERE hotspot_user_id = $1 AND operation = 'DELETE' AND status IN ('PENDING', 'PROCESSING') LIMIT 1`, [req.params.id]);
                if (!pending.rowCount) {
                    await client.query(`INSERT INTO provisioning_queue (hotspot_user_id, operation, status, max_attempts)
                        VALUES ($1, 'DELETE', 'PENDING', 8)`, [req.params.id]);
                    queued = true;
                }
            }
            await lifecycleAudit(client, req, 'REVOKE_VOUCHER', 'hotspot_users', req.params.id, {
                reason, router_cleanup_queued: queued,
            });
            return { revoked: true, router_cleanup_queued: queued, id: req.params.id };
        });
        return res.json(result);
    } catch (err) { return error(res, err); }
}

async function cancelNotification(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid notification ID.' });
    let reason;
    try { reason = requireReason(req.body?.reason); } catch (err) { return error(res, err); }
    try {
        const result = await withTransaction(async client => {
            const current = await client.query('SELECT id, recipient, status FROM subscriber_notifications WHERE id = $1 FOR UPDATE', [req.params.id]);
            if (!current.rowCount) throw problem('Notification not found.', 404);
            const notification = current.rows[0];
            requireConfirmation(req.body?.confirm, notification.recipient);
            if (notification.status === 'PROCESSING') throw problem('This message is already with the SMS worker. Wait for its result instead.', 409);
            if (notification.status !== 'QUEUED') throw problem('Only a queued message can be cancelled.', 409);
            await client.query(`UPDATE subscriber_notifications SET status = 'CANCELLED', cancelled_at = NOW(), cancel_reason = $1
                WHERE id = $2`, [reason, req.params.id]);
            await lifecycleAudit(client, req, 'CANCEL_SUBSCRIBER_NOTIFICATION', 'subscriber_notifications', req.params.id, { reason });
            return { cancelled: true, id: req.params.id };
        });
        return res.json(result);
    } catch (err) { return error(res, err); }
}

async function deleteNotification(req, res) {
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid notification ID.' });
    let reason;
    try { reason = requireReason(req.body?.reason); } catch (err) { return error(res, err); }
    try {
        const result = await withTransaction(async client => {
            const current = await client.query('SELECT id, recipient, status, kind FROM subscriber_notifications WHERE id = $1 FOR UPDATE', [req.params.id]);
            if (!current.rowCount) throw problem('Notification not found.', 404);
            const notification = current.rows[0];
            requireConfirmation(req.body?.confirm, notification.recipient);
            if (!['SENT', 'FAILED', 'CANCELLED'].includes(notification.status)) {
                throw problem('Cancel a queued message first. Processing messages cannot be removed.', 409);
            }
            await client.query('DELETE FROM subscriber_notifications WHERE id = $1', [req.params.id]);
            await lifecycleAudit(client, req, 'DELETE_SUBSCRIBER_NOTIFICATION', 'subscriber_notifications', req.params.id, {
                reason, kind: notification.kind, status: notification.status,
            });
            return { deleted: true, id: req.params.id };
        });
        return res.json(result);
    } catch (err) { return error(res, err); }
}

module.exports = {
    createSubscriber, listSubscribers, getSubscriber, notifications, createService, linkVoucher, listServiceVouchers,
    updateSubscriber, deleteSubscriber, restoreSubscriber, updateService, deleteService, restoreService,
    revokeVoucher, cancelNotification, deleteNotification,
};
