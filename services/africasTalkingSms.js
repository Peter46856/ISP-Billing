'use strict';

const axios = require('axios');
const { registryQuery, registryTransaction } = require('../db');
const { encryptSecret, decryptSecret } = require('../utils/crypto');
const problem = (message, status = 400) => Object.assign(new Error(message), { status });
const provider = 'AFRICAS_TALKING_SMS';
function safeGateway(row) {
    const raw = row?.credentials_json || {};
    return { provider_name: provider, is_active: Boolean(row?.is_active), configuration: { username: raw.username || '', sender_id: raw.sender_id || '', environment: raw.environment || 'sandbox' }, api_key_configured: Boolean(raw.api_key) };
}
function validate(body) {
    const data = body?.credentials;
    if (typeof body?.is_active !== 'boolean' || !data || typeof data !== 'object' || Array.isArray(data)) throw problem('SMS settings and active status are required.');
    if (Object.keys(data).some(key => !['username','api_key','sender_id','environment'].includes(key)) || typeof data.username !== 'string' || !data.username.trim() || data.username.length > 100 || typeof data.api_key !== 'string' || !data.api_key.trim() || data.api_key.length > 2048 || typeof data.sender_id !== 'string' || data.sender_id.trim().length > 30 || !['sandbox','production'].includes(data.environment)) throw problem('Provide a username, API key, optional registered sender ID, and sandbox or production environment.');
}
async function listGateway() { return safeGateway((await registryQuery('SELECT * FROM platform.notification_gateways WHERE provider_name=$1', [provider])).rows[0]); }
async function saveGateway(body, actor) {
    validate(body);
    const data = body.credentials;
    return registryTransaction(async client => {
        const credentials = { username: data.username.trim(), api_key: encryptSecret(data.api_key.trim()), sender_id: data.sender_id.trim(), environment: data.environment };
        const row = (await client.query(`INSERT INTO platform.notification_gateways(provider_name,credentials_json,is_active) VALUES($1,$2,$3)
          ON CONFLICT(provider_name) DO UPDATE SET credentials_json=EXCLUDED.credentials_json,is_active=EXCLUDED.is_active,updated_at=NOW() RETURNING *`, [provider, JSON.stringify(credentials), body.is_active])).rows[0];
        await client.query(`INSERT INTO platform.audit_log(actor_id,action,details) VALUES($1,'SAVE_AFRICAS_TALKING_SMS',$2)`, [actor, JSON.stringify({ is_active: body.is_active, environment: data.environment })]);
        return safeGateway(row);
    });
}
async function settings() {
    const row = (await registryQuery('SELECT * FROM platform.notification_gateways WHERE provider_name=$1 AND is_active=TRUE', [provider])).rows[0];
    if (!row) return null;
    const data = row.credentials_json;
    return { username: data.username, apiKey: decryptSecret(data.api_key), senderId: data.sender_id || '', url: data.environment === 'production' ? 'https://api.africastalking.com/version1/messaging' : 'https://api.sandbox.africastalking.com/version1/messaging' };
}
async function claimSms() {
    return registryTransaction(async client => {
        const result = await client.query(`SELECT id,recipient,message FROM platform.notification_outbox WHERE channel='SMS' AND status='QUEUED' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED`);
        if (!result.rowCount) return null;
        await client.query("UPDATE platform.notification_outbox SET status='PROCESSING' WHERE id=$1", [result.rows[0].id]);
        return result.rows[0];
    });
}
async function dispatchOne() {
    const config = await settings(); if (!config) return { sent: 0, reason: 'DISABLED' };
    const item = await claimSms(); if (!item) return { sent: 0, reason: 'EMPTY' };
    try {
        const form = new URLSearchParams({ username: config.username, to: '+' + item.recipient, message: item.message });
        if (config.senderId) form.set('from', config.senderId);
        const response = await axios.post(config.url, form.toString(), { headers: { apiKey: config.apiKey, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15000, validateStatus: status => status >= 200 && status < 300 });
        const recipient = response.data?.SMSMessageData?.Recipients?.[0];
        if (!recipient?.messageId) throw new Error('Provider did not return a message ID.');
        await registryQuery("UPDATE platform.notification_outbox SET status='SENT',provider_reference=$1,delivered_at=NOW() WHERE id=$2", [String(recipient.messageId).slice(0, 200), item.id]);
        return { sent: 1 };
    } catch (_err) {
        await registryQuery("UPDATE platform.notification_outbox SET status='FAILED',error_message='SMS provider rejected or could not accept the message' WHERE id=$1", [item.id]);
        return { sent: 0, reason: 'FAILED' };
    }
}
module.exports = { listGateway, saveGateway, dispatchOne };
