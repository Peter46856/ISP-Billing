'use strict';
const config = require('../config/env');
const { query } = require('../db');
const { decryptSecret } = require('../utils/crypto');
const tenancy = require('../utils/tenantContext');
async function credentials(provider) {
    tenancy.requireTenant();
    const result = await query('SELECT credentials_json, is_active FROM gateways_config WHERE provider_name = $1', [provider]);
    if (!result.rowCount) return null;
    if (!result.rows[0].is_active) throw new Error('This ISP gateway is disabled.');
    const value = { ...result.rows[0].credentials_json };
    for (const key of ['consumer_secret','passkey','webhook_secret','router_pass','api_key']) if (value[key]) value[key] = decryptSecret(value[key]);
    return value;
}
async function gateway(kind) {
    const fallback = config[kind];
    if (!tenancy.enabled()) return fallback;
    const tenant = tenancy.requireTenant();
    const data = await credentials({ mpesa: 'MPESA_DARAJA', aggregator: 'AIRTEL_MONEY', mikrotik: 'MIKROTIK_ROUTER' }[kind]);
    if (!data) {
        if (tenant.legacy_config) {
            if (kind !== 'mpesa' || !fallback.callbackUrl) return fallback;
            const callback = new URL(fallback.callbackUrl); callback.searchParams.set('isp', tenant.slug);
            return { ...fallback, callbackUrl: callback.toString() };
        }
        throw new Error('Configure this ISP gateway before using it. Platform credentials are never shared.');
    }
    if (kind === 'mpesa') {
        let callback;
        try { callback = new URL(data.callback_url); } catch (_err) { throw new Error('Configure a valid ISP callback URL.'); }
        if (callback.protocol !== 'https:' || callback.username || callback.password) throw new Error('Callback requires HTTPS without embedded credentials.');
        if (!callback.pathname.endsWith('/webhooks/mpesa') && !callback.pathname.endsWith('/webhooks/' + tenant.slug + '/mpesa')) throw new Error('M-Pesa callback must target this ISP webhook route.');
        callback.searchParams.set('isp', tenant.slug);
        return { consumerKey: data.consumer_key, consumerSecret: data.consumer_secret, shortcode: data.shortcode, passkey: data.passkey,
            callbackUrl: callback.toString(), baseUrl: data.environment === 'production' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke' };
    }
    if (kind === 'aggregator') return { apiKey: data.api_key, baseUrl: data.base_url, webhookSecret: data.webhook_secret };
    if(data.nas_id){
        const nas=(await query('SELECT host,port,api_username,encrypted_password FROM network_access_servers WHERE id=$1',[data.nas_id])).rows[0];
        if(!nas)throw new Error('The default Hotspot router is unavailable.');
        return {host:nas.host,port:nas.port,user:nas.api_username,password:decryptSecret(nas.encrypted_password),useSsl:true};
    }
    if (typeof data.router_host !== 'string' || !/^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(data.router_host)) throw new Error('Configure an ISP router IPv4 address or DNS host.');
    if (!Number.isInteger(Number(data.router_port || 443)) || Number(data.router_port || 443) < 1 || Number(data.router_port || 443) > 65535) throw new Error('Invalid ISP router port.');
    if (data.use_ssl === false) throw new Error('Tenant router connections require HTTPS.');
    return { host: data.router_host, port: Number(data.router_port || 443), user: data.router_user, password: data.router_pass, useSsl: true };
}
module.exports = { gateway };
