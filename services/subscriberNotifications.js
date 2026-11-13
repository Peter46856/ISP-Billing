'use strict';

/**
 * Subscriber-facing invoice and reminder messages.
 *
 * Rows live in the tenant `subscriber_notifications` outbox. A notice is
 * queued only while this ISP has an active Africa's Talking SMS gateway, so
 * enabling SMS later never replays a backlog of old invoices. Delivery is a
 * separate worker pass: a failed SMS never changes an invoice, receipt or
 * access decision, and every failure stays visible to an operator.
 */

const axios = require('axios');
const config = require('../config/env');
const { query, withTransaction } = require('../db');
const { decryptSecret } = require('../utils/crypto');
const logger = require('../utils/logger');

const PROVIDER = 'AFRICAS_TALKING_SMS';
const MAX_BODY = 480;
const DELIVERED_STAGES = ['DUE_SOON', 'OVERDUE'];

function kes(minor) {
    const value = BigInt(minor);
    return (value / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' +
        (value % 100n).toString().padStart(2, '0');
}

function firstName(displayName) {
    const first = String(displayName || '').trim().split(/\s+/)[0];
    return (first || 'customer').slice(0, 40);
}

// node-postgres can return DATE columns as a Date; the message needs the
// calendar date the subscriber sees, not a timestamp with a timezone.
function isoDate(value) {
    if (typeof value === 'string') return value.slice(0, 10);
    return new Date(value).toISOString().slice(0, 10);
}

function paymentLine(account, shortcode) {
    return shortcode ? 'Pay via PayBill ' + shortcode + ', account ' + account + '.' : 'Pay via PayBill, account ' + account + '.';
}

function invoiceBody(row) {
    const text = 'Hello ' + firstName(row.display_name) + ', invoice #' + row.invoice_number + ' for ' + row.plan_name +
        ' is KES ' + kes(row.total_minor) + ', due ' + isoDate(row.due_date) + '. ' + paymentLine(row.billing_account, row.paybill);
    return text.slice(0, MAX_BODY);
}

function dunningBody(row, stage) {
    const due = 'KES ' + kes(row.outstanding_minor) + ' due ' + isoDate(row.due_date);
    const text = stage === 'OVERDUE'
        ? 'Invoice #' + row.invoice_number + ' (' + due + ') is overdue. ' + paymentLine(row.billing_account, row.paybill) + ' Access may be restricted.'
        : 'Reminder: invoice #' + row.invoice_number + ' (' + due + '). ' + paymentLine(row.billing_account, row.paybill);
    return text.slice(0, MAX_BODY);
}

async function enqueue(client, item) {
    await client.query(`INSERT INTO subscriber_notifications
        (subscriber_id, service_id, invoice_id, kind, recipient, body, request_key)
        VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (request_key) DO NOTHING`,
    [item.subscriber_id, item.service_id || null, item.invoice_id || null, item.kind, item.recipient, item.body, item.request_key]);
}

const ACTIVE_GATEWAY = `EXISTS (SELECT 1 FROM gateways_config g WHERE g.provider_name = $2 AND g.is_active)`;
const PAYBILL = `(SELECT credentials_json->>'shortcode' FROM gateways_config WHERE provider_name = 'MPESA_DARAJA' AND is_active)`;

async function queueIssuedInvoice(client, invoice) {
    const result = await client.query(`SELECT sub.id AS subscriber_id, sub.phone, sub.display_name, s.billing_account, p.plan_name,
            ${PAYBILL} AS paybill
        FROM subscriber_services s
        JOIN subscribers sub ON sub.id = s.subscriber_id
        JOIN pricing_plans p ON p.id = s.plan_id
        WHERE s.id = $1 AND ${ACTIVE_GATEWAY}`, [invoice.service_id, PROVIDER]);
    const row = result && result.rows && result.rows[0];
    if (!row) return null;
    if (!row.paybill) row.paybill = config.mpesa.shortcode || '';
    await enqueue(client, {
        subscriber_id: row.subscriber_id,
        service_id: invoice.service_id,
        invoice_id: invoice.id,
        kind: 'INVOICE_ISSUED',
        recipient: row.phone,
        body: invoiceBody({ ...row, invoice_number: invoice.invoice_number, total_minor: invoice.total_minor, due_date: invoice.due_date }),
        request_key: 'invoice:' + invoice.id,
    });
    return row;
}

async function queueDunningNotice(client, notice) {
    if (!DELIVERED_STAGES.includes(notice.stage)) return null;
    const result = await client.query(`SELECT i.invoice_number, i.due_date::text AS due_date, b.outstanding_minor::text AS outstanding_minor,
            sub.id AS subscriber_id, sub.phone, sub.display_name, s.billing_account, p.plan_name, ${PAYBILL} AS paybill,
            (i.issued_at AT TIME ZONE 'Africa/Nairobi')::date < (NOW() AT TIME ZONE 'Africa/Nairobi')::date AS issued_before_today,
            i.due_date < (NOW() AT TIME ZONE 'Africa/Nairobi')::date AS past_due,
            i.due_date <= (NOW() AT TIME ZONE 'Africa/Nairobi')::date + 3 AS due_soon
        FROM billing_invoice_balances b
        JOIN billing_invoices i ON i.id = b.id
        JOIN subscriber_services s ON s.id = i.service_id
        JOIN subscribers sub ON sub.id = i.subscriber_id
        JOIN pricing_plans p ON p.id = s.plan_id
        WHERE i.id = $1 AND ${ACTIVE_GATEWAY}`, [notice.invoice_id, PROVIDER]);
    const row = result && result.rows && result.rows[0];
    if (!row) return null;
    // The invoice message is the first notice. Reminders are sent for invoices
    // issued before today, and only when their stage is actually true now.
    if (!row.issued_before_today) return null;
    if (notice.stage === 'OVERDUE' && !row.past_due) return null;
    if (notice.stage === 'DUE_SOON' && (!row.due_soon || row.past_due)) return null;
    if (!row.paybill) row.paybill = config.mpesa.shortcode || '';
    await enqueue(client, {
        subscriber_id: row.subscriber_id,
        service_id: notice.service_id,
        invoice_id: notice.invoice_id,
        kind: notice.stage,
        recipient: row.phone,
        body: dunningBody(row, notice.stage),
        request_key: 'notice:' + notice.id,
    });
    return row;
}

async function settings() {
    const row = (await query('SELECT credentials_json, is_active FROM gateways_config WHERE provider_name = $1', [PROVIDER])).rows[0];
    if (!row || !row.is_active) return null;
    const data = row.credentials_json || {};
    if (typeof data.username !== 'string' || typeof data.api_key !== 'string') return null;
    return {
        username: data.username,
        apiKey: decryptSecret(data.api_key),
        senderId: data.sender_id || '',
        url: data.environment === 'production'
            ? 'https://api.africastalking.com/version1/messaging'
            : 'https://api.sandbox.africastalking.com/version1/messaging',
    };
}

async function claim() {
    return withTransaction(async (client) => {
        const result = await client.query(`SELECT id, recipient, body FROM subscriber_notifications
            WHERE status = 'QUEUED' ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`);
        if (!result.rowCount) return null;
        await client.query("UPDATE subscriber_notifications SET status = 'PROCESSING', attempts = attempts + 1 WHERE id = $1", [result.rows[0].id]);
        return result.rows[0];
    });
}

async function dispatchOne() {
    const gateway = await settings();
    if (!gateway) return { sent: 0, reason: 'DISABLED' };
    const item = await claim();
    if (!item) return { sent: 0, reason: 'EMPTY' };
    try {
        const form = new URLSearchParams({ username: gateway.username, to: '+' + item.recipient, message: item.body });
        if (gateway.senderId) form.set('from', gateway.senderId);
        const response = await axios.post(gateway.url, form.toString(), {
            headers: { apiKey: gateway.apiKey, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
            timeout: 15000,
            validateStatus: status => status >= 200 && status < 300,
        });
        const recipient = response.data?.SMSMessageData?.Recipients?.[0];
        if (!recipient?.messageId) throw new Error('Provider did not return a message ID.');
        await query("UPDATE subscriber_notifications SET status = 'SENT', provider_reference = $1, sent_at = NOW() WHERE id = $2",
            [String(recipient.messageId).slice(0, 200), item.id]);
        return { sent: 1 };
    } catch (err) {
        // The recipient and body are personal data; only the generic reason and
        // the row id are logged/store. The message itself stays in the outbox.
        logger.warn({ notification_id: item.id, code: err.code || 'SMS_DELIVERY' }, '[SUBSCRIBER MESSAGES] Delivery failed');
        await query(`UPDATE subscriber_notifications SET status = 'FAILED',
            error_message = 'SMS provider rejected or could not accept the message' WHERE id = $1`, [item.id]);
        return { sent: 0, reason: 'FAILED' };
    }
}

async function runPass() {
    let sent = 0;
    for (let i = 0; i < 20; i += 1) {
        const result = await dispatchOne();
        if (!result.sent) return { sent, reason: result.reason };
        sent += 1;
    }
    return { sent, reason: 'BATCH_LIMIT' };
}

async function listForSubscriber(subscriberId, limit = 50, offset = 0) {
    const result = await query(`SELECT id, kind, recipient, body, status, attempts, provider_reference, error_message, created_at, sent_at
        FROM subscriber_notifications WHERE subscriber_id = $1
        ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`, [subscriberId, limit, offset]);
    return result.rows;
}

module.exports = {
    queueIssuedInvoice,
    queueDunningNotice,
    dispatchOne,
    runPass,
    listForSubscriber,
    settings,
    _test: { kes, isoDate, invoiceBody, dunningBody },
};
