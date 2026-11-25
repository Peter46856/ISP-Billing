'use strict';

const axios = require('axios');
const crypto = require('crypto');
const { registryQuery, registryTransaction } = require('../db');
const { encryptSecret, decryptSecret } = require('../utils/crypto');
const { normalizeKenyanPhone } = require('../utils/phoneNormalizer');
const logger = require('../utils/logger');

const sensitive = new Set(['consumer_secret', 'passkey']);
let cachedToken = null;
const problem = (message, status = 400) => Object.assign(new Error(message), { status });
const id = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9-]{36}$/i.test(value);
const nowNairobi = () => {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return ['year', 'month', 'day', 'hour', 'minute', 'second'].map(key => values[key]).join('');
};
function publicGateway(row) {
    const configuration = {}, configured_secrets = {};
    for (const [key, value] of Object.entries(row?.credentials_json || {})) {
        if (sensitive.has(key)) configured_secrets[key] = Boolean(value);
        else configuration[key] = value;
    }
    return { provider_name: 'MPESA_DARAJA', is_active: Boolean(row?.is_active), configuration, configured_secrets };
}
function validateGateway(body) {
    const data = body?.credentials;
    if (typeof body?.is_active !== 'boolean' || !data || typeof data !== 'object' || Array.isArray(data)) throw problem('Payment settings and active status are required.');
    const fields = ['consumer_key', 'consumer_secret', 'shortcode', 'passkey', 'callback_url', 'environment'];
    if (Object.keys(data).some(key => !fields.includes(key))) throw problem('Unsupported payment setting.');
    if (!/^\d{1,20}$/.test(String(data.shortcode || '')) || !['sandbox', 'production'].includes(data.environment)) throw problem('Use a numeric shortcode and sandbox or production environment.');
    let callback; try { callback = new URL(data.callback_url); } catch (_err) { throw problem('Platform callback must be a valid HTTPS URL.'); }
    if (callback.protocol !== 'https:' || callback.username || callback.password || callback.hash || callback.pathname !== '/webhooks/platform/mpesa') throw problem('Platform callback must be HTTPS and end exactly in /webhooks/platform/mpesa.');
    for (const key of ['consumer_key', 'consumer_secret', 'passkey']) if (typeof data[key] !== 'string' || !data[key].trim() || data[key].length > 2048) throw problem('Complete all M-Pesa credentials.');
}
async function listGateway() {
    const row = (await registryQuery("SELECT * FROM platform.payment_gateways WHERE provider_name='MPESA_DARAJA'")).rows[0];
    return publicGateway(row);
}
async function saveGateway(body, actor) {
    validateGateway(body);
    return registryTransaction(async client => {
        const old = (await client.query("SELECT credentials_json FROM platform.payment_gateways WHERE provider_name='MPESA_DARAJA' FOR UPDATE")).rows[0];
        const credentials = { ...(old?.credentials_json || {}) };
        for (const [key, value] of Object.entries(body.credentials)) credentials[key] = sensitive.has(key) ? encryptSecret(value.trim()) : value.trim();
        const row = (await client.query(`INSERT INTO platform.payment_gateways(provider_name,credentials_json,is_active) VALUES('MPESA_DARAJA',$1,$2)
          ON CONFLICT(provider_name) DO UPDATE SET credentials_json=EXCLUDED.credentials_json,is_active=EXCLUDED.is_active,updated_at=NOW() RETURNING *`, [JSON.stringify(credentials), body.is_active])).rows[0];
        await client.query(`INSERT INTO platform.audit_log(actor_id,action,details) VALUES($1,'SAVE_PLATFORM_PAYMENT_GATEWAY',$2)`, [actor, JSON.stringify({ provider: 'MPESA_DARAJA', is_active: body.is_active })]);
        return publicGateway(row);
    });
}
async function gateway() {
    const row = (await registryQuery("SELECT * FROM platform.payment_gateways WHERE provider_name='MPESA_DARAJA' AND is_active=TRUE")).rows[0];
    if (!row) throw problem('The platform M-Pesa collection account is not configured.', 409);
    const raw = row.credentials_json || {};
    return { consumerKey: raw.consumer_key, consumerSecret: decryptSecret(raw.consumer_secret), shortcode: raw.shortcode, passkey: decryptSecret(raw.passkey), callbackUrl: raw.callback_url, baseUrl: raw.environment === 'production' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke' };
}
async function accessToken(settings) {
    const fingerprint = crypto.createHash('sha256').update(settings.consumerKey + settings.consumerSecret + settings.baseUrl).digest('hex');
    if (cachedToken && cachedToken.fingerprint === fingerprint && cachedToken.expiresAt > Date.now()) return cachedToken.token;
    let response; try { response = await axios.get(settings.baseUrl + '/oauth/v1/generate?grant_type=client_credentials', { headers: { Authorization: 'Basic ' + Buffer.from(settings.consumerKey + ':' + settings.consumerSecret).toString('base64') }, timeout: 10000 }); }
    catch (_err) { throw problem('Could not authenticate to the platform M-Pesa account. Check credentials and connectivity.', 503); }
    if (!response.data?.access_token) throw problem('Platform M-Pesa did not return an access token.', 503);
    cachedToken = { fingerprint, token: response.data.access_token, expiresAt: Date.now() + (Math.max(60, Number(response.data.expires_in) || 3600) - 60) * 1000 };
    return cachedToken.token;
}
async function initiate(tenantId, phone) {
    if (!id(tenantId)) throw problem('Invalid ISP account.');
    const normalizedPhone = normalizeKenyanPhone(phone);
    // Payment state and paid totals are derived from append-only receipts.
    // The historical invoice row is never updated after it is issued.
    const invoice = (await registryQuery(`SELECT id,invoice_number,total_minor,paid_minor,outstanding_minor,payment_status
      FROM platform.subscription_invoice_balances
      WHERE tenant_id=$1 AND payment_status IN ('UNPAID','PARTIAL') AND legacy_status <> 'VOID'
      ORDER BY due_at,id LIMIT 1`, [tenantId])).rows[0];
    if (!invoice) throw problem('There is no unpaid platform invoice.', 409);
    const due = BigInt(invoice.total_minor) - BigInt(invoice.paid_minor);
    if (due <= 0n || due % 100n !== 0n) throw problem('This invoice cannot be collected by STK. Contact the platform owner for an adjustment.', 409);
    const settings = await gateway(); const timestamp = nowNairobi(); const token = await accessToken(settings);
    const password = Buffer.from(settings.shortcode + settings.passkey + timestamp).toString('base64');

    // Reserve the attempt before prompting the customer. If the insert fails
    // we never send an STK push that the platform cannot match on callback.
    const tentativeReference = 'PL-STK-' + crypto.randomUUID();
    let attemptId;
    try {
        attemptId = (await registryQuery(`INSERT INTO platform.payment_attempts(invoice_id,tenant_id,provider,checkout_reference,merchant_reference,phone,amount_minor)
          VALUES($1,$2,'MPESA_DARAJA',$3,NULL,$4,$5) RETURNING id`,
        [invoice.id, tenantId, tentativeReference, normalizedPhone, due.toString()])).rows[0].id;
    } catch (err) {
        if (err.code === '23505') throw problem('A payment prompt for this invoice is already pending. Complete or cancel it before trying again.', 409);
        throw problem('Could not reserve the platform payment attempt.', 503);
    }

    let response; try { response = await axios.post(settings.baseUrl + '/mpesa/stkpush/v1/processrequest', { BusinessShortCode: settings.shortcode, Password: password, Timestamp: timestamp, TransactionType: 'CustomerPayBillOnline', Amount: Number(due / 100n), PartyA: normalizedPhone, PartyB: settings.shortcode, PhoneNumber: normalizedPhone, CallBackURL: settings.callbackUrl, AccountReference: 'PL' + invoice.invoice_number, TransactionDesc: 'Billing platform subscription' }, { headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, timeout: 15000 }); }
    catch (_err) {
        await registryQuery("UPDATE platform.payment_attempts SET status='FAILED',updated_at=NOW() WHERE id=$1 AND status='PENDING'", [attemptId]).catch(() => {});
        throw problem('Could not send the M-Pesa prompt. Try again shortly.', 503);
    }
    const data = response.data || {};
    if (String(data.ResponseCode) !== '0' || !data.CheckoutRequestID) {
        await registryQuery("UPDATE platform.payment_attempts SET status='FAILED',updated_at=NOW() WHERE id=$1 AND status='PENDING'", [attemptId]).catch(() => {});
        throw problem(data.ResponseDescription || 'M-Pesa rejected the payment request.', 409);
    }

    // Bind the provider reference the callback matches on. Retry transient
    // failures so an accepted prompt is never left unmatchable.
    let bound = false; let bindError = null;
    for (let attempt = 0; attempt < 3 && !bound; attempt += 1) {
        try {
            await registryQuery("UPDATE platform.payment_attempts SET checkout_reference=$1,merchant_reference=$2,updated_at=NOW() WHERE id=$3 AND status='PENDING'",
                [data.CheckoutRequestID, data.MerchantRequestID || null, attemptId]);
            bound = true;
        } catch (err) { bindError = err; }
    }
    if (!bound) {
        logger.error({ err: bindError, attemptId, checkout: data.CheckoutRequestID }, '[PLATFORM MPESA] Prompt accepted but attempt could not be updated');
        throw problem(`Payment prompt was sent but could not be recorded. Contact the platform owner with reference ${data.CheckoutRequestID}.`, 503);
    }
    return { checkout_request_id: data.CheckoutRequestID, invoice_number: invoice.invoice_number, amount_minor: due.toString() };
}
function metadata(items, name) { return Array.isArray(items) ? items.find(item => item?.Name === name)?.Value : undefined; }
async function settleCallback(body) {
    const callback = body?.Body?.stkCallback, checkout = callback?.CheckoutRequestID;
    if (!checkout || !Number.isInteger(Number(callback?.ResultCode))) throw problem('Invalid M-Pesa callback.');
    return registryTransaction(async client => {
        const attempt = (await client.query('SELECT * FROM platform.payment_attempts WHERE checkout_reference=$1 FOR UPDATE', [checkout])).rows[0];
        if (!attempt || attempt.status !== 'PENDING') return { status: 'IGNORED' };
        if (Number(callback.ResultCode) !== 0) { await client.query("UPDATE platform.payment_attempts SET status='FAILED',provider_result=$1,updated_at=NOW() WHERE id=$2", [JSON.stringify({ code: callback.ResultCode, description: callback.ResultDesc }), attempt.id]); return { status: 'FAILED' }; }
        const amount = metadata(callback.CallbackMetadata?.Item, 'Amount'), receipt = metadata(callback.CallbackMetadata?.Item, 'MpesaReceiptNumber'), phone = metadata(callback.CallbackMetadata?.Item, 'PhoneNumber');
        const amountMinor = typeof amount === 'number' && Number.isFinite(amount) ? BigInt(Math.round(amount * 100)) : null;
        if (!amountMinor || amountMinor !== BigInt(attempt.amount_minor) || typeof receipt !== 'string' || !receipt || normalizeKenyanPhone(phone) !== attempt.phone) throw problem('M-Pesa callback does not match the pending platform invoice.');
        const invoice = (await client.query('SELECT id,total_minor FROM platform.subscription_invoices WHERE id=$1 FOR SHARE', [attempt.invoice_id])).rows[0];
        const balance = (await client.query('SELECT paid_minor,outstanding_minor FROM platform.subscription_invoice_balances WHERE id=$1', [attempt.invoice_id])).rows[0];
        if (!invoice || !balance || BigInt(balance.outstanding_minor) < amountMinor ||
            BigInt(balance.paid_minor) + amountMinor > BigInt(invoice.total_minor)) {
            throw problem('Platform invoice balance changed before settlement.');
        }
        await client.query(`INSERT INTO platform.subscription_receipts
                (tenant_id,invoice_id,request_key,provider_reference,amount_minor,payment_method,received_by)
            VALUES ($1,$2,$3,$4,$5,'MPESA_DARAJA','SYSTEM')`,
        [attempt.tenant_id, invoice.id, 'platform-stk:' + attempt.id, receipt, amountMinor.toString()]);
        await client.query(`INSERT INTO platform.audit_log (actor_id,action,resource_id,details)
            VALUES (NULL,'RECORD_PLATFORM_SUBSCRIPTION_RECEIPT',$1,$2)`,
        [invoice.id, JSON.stringify({ receipt, amount_minor: amountMinor.toString(), invoice_id: invoice.id })]);
        await client.query("UPDATE platform.payment_attempts SET status='SUCCESS',receipt_reference=$1,provider_result=$2,updated_at=NOW() WHERE id=$3", [receipt, JSON.stringify({ code: callback.ResultCode, description: callback.ResultDesc }), attempt.id]);
        return { status: 'SUCCESS' };
    });
}

module.exports = { listGateway, saveGateway, initiate, settleCallback };
