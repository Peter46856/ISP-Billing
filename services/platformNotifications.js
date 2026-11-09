'use strict';

const { registryQuery, registryTransaction } = require('../db');
const { normalizeKenyanPhone } = require('../utils/phoneNormalizer');
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9-]{36}$/i.test(value);
const problem = (message, status = 400) => Object.assign(new Error(message), { status });
const validEmail = value => typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && value.length <= 254;
function mask(channel, destination) {
    if (channel === 'EMAIL') { const [local, domain] = destination.split('@'); return (local.slice(0, 2) || '*') + '***@' + domain; }
    return destination.slice(0, 5) + '****' + destination.slice(-3);
}
function validateContact(body) {
    const channel = body?.channel;
    if (!['SMS','WHATSAPP','EMAIL'].includes(channel) || typeof body?.destination !== 'string') throw problem('Choose SMS, WhatsApp, or email and provide a valid destination.');
    try {
        const destination = channel === 'EMAIL' ? body.destination.trim().toLowerCase() : normalizeKenyanPhone(body.destination);
        if (channel === 'EMAIL' && !validEmail(destination)) throw new Error();
        return { channel, destination };
    } catch (_err) { throw problem(channel === 'EMAIL' ? 'Provide a valid email address.' : 'Provide a valid Kenyan phone number.'); }
}
async function listContacts(tenantId) {
    if (!uuid(tenantId)) throw problem('Invalid ISP.');
    const rows = (await registryQuery(`SELECT id,channel,destination,is_active,created_at FROM platform.notification_contacts WHERE tenant_id=$1 ORDER BY channel,created_at`, [tenantId])).rows;
    return rows.map(row => ({ ...row, destination: mask(row.channel, row.destination) }));
}
async function addContact(tenantId, body, actor) {
    if (!uuid(tenantId)) throw problem('Invalid ISP.');
    const contact = validateContact(body);
    return registryTransaction(async client => {
        const tenant = await client.query('SELECT id FROM platform.tenants WHERE id=$1 FOR SHARE', [tenantId]);
        if (!tenant.rowCount) throw problem('ISP not found.', 404);
        const result = await client.query(`INSERT INTO platform.notification_contacts(tenant_id,channel,destination) VALUES($1,$2,$3)
            ON CONFLICT(tenant_id,channel,destination) DO UPDATE SET is_active=TRUE,updated_at=NOW()
            RETURNING id,channel,destination,is_active,created_at`, [tenantId, contact.channel, contact.destination]);
        await client.query(`INSERT INTO platform.audit_log(actor_id,action,resource_id,details) VALUES($1,'ADD_NOTIFICATION_CONTACT',$2,$3)`, [actor, result.rows[0].id, JSON.stringify({ tenant_id: tenantId, channel: contact.channel })]);
        return { ...result.rows[0], destination: mask(contact.channel, contact.destination) };
    });
}
async function setContactState(tenantId, contactId, isActive, actor) {
    if (!uuid(tenantId) || !uuid(contactId) || typeof isActive !== 'boolean') throw problem('Valid contact and status required.');
    return registryTransaction(async client => {
        const result = await client.query(`UPDATE platform.notification_contacts SET is_active=$1,updated_at=NOW() WHERE id=$2 AND tenant_id=$3
          RETURNING id,channel,destination,is_active`, [isActive, contactId, tenantId]);
        if (!result.rowCount) throw problem('Notification contact not found.', 404);
        await client.query(`INSERT INTO platform.audit_log(actor_id,action,resource_id,details) VALUES($1,'SET_NOTIFICATION_CONTACT_STATE',$2,$3)`, [actor, contactId, JSON.stringify({ tenant_id: tenantId, is_active: isActive })]);
        const row = result.rows[0]; return { ...row, destination: mask(row.channel, row.destination) };
    });
}
function message(stage, name, invoiceNumber, dueDate) {
    const action = stage === 'DUE_SOON' ? 'is due soon' : stage === 'GRACE' ? 'is awaiting payment during its grace period' : 'is overdue';
    return `Hotspot Billing: ${name}, platform invoice PL-${invoiceNumber} ${action}. Due date: ${dueDate}. Sign in to your ISP portal to pay.`;
}
async function queueDunningOutbox(client) {
    const notices = (await client.query(`SELECT n.id,n.tenant_id,n.invoice_id,n.stage,t.name,i.invoice_number,i.due_at::date::text AS due_on
      FROM platform.dunning_notices n JOIN platform.tenants t ON t.id=n.tenant_id JOIN platform.subscription_invoices i ON i.id=n.invoice_id`)).rows;
    let queued = 0;
    for (const notice of notices) {
        const contacts = (await client.query(`SELECT id,channel,destination FROM platform.notification_contacts WHERE tenant_id=$1 AND is_active=TRUE`, [notice.tenant_id])).rows;
        for (const contact of contacts) {
            const text = message(notice.stage, notice.name, notice.invoice_number, notice.due_on);
            const result = await client.query(`INSERT INTO platform.notification_outbox(tenant_id,invoice_id,notice_id,contact_id,channel,recipient,subject,message)
                VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(notice_id,contact_id) DO NOTHING`, [notice.tenant_id, notice.invoice_id, notice.id, contact.id, contact.channel, contact.destination, 'Platform subscription reminder', text]);
            queued += result.rowCount;
        }
    }
    return queued;
}
async function listOutbox(tenantId = null) {
    if (tenantId && !uuid(tenantId)) throw problem('Invalid ISP.');
    const rows = (await registryQuery(`SELECT o.id,o.tenant_id,t.name AS tenant_name,o.channel,o.recipient,o.subject,o.message,o.status,o.error_message,o.created_at,o.delivered_at,
      i.invoice_number,n.stage FROM platform.notification_outbox o JOIN platform.tenants t ON t.id=o.tenant_id
      JOIN platform.subscription_invoices i ON i.id=o.invoice_id JOIN platform.dunning_notices n ON n.id=o.notice_id
      ${tenantId ? 'WHERE o.tenant_id=$1' : ''} ORDER BY o.created_at DESC LIMIT 200`, tenantId ? [tenantId] : [])).rows;
    return rows.map(row => ({ ...row, recipient: mask(row.channel, row.recipient) }));
}
module.exports = { listContacts, addContact, setContactState, queueDunningOutbox, listOutbox };
