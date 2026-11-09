'use strict';
const axios = require('axios');
const { decryptSecret } = require('../utils/crypto');

async function applyPppoePolicy(config, operation) {
    const client = axios.create({
        baseURL: `https://${config.host}:${config.port}/rest`, timeout: 8000,
        auth: { username: config.api_username, password: decryptSecret(config.nas_password) },
        maxRedirects: 0, // Never forward router credentials to another host.
    });
    async function call(method, path, data) {
        try { return (await client.request({ method, url: path, ...(data ? { data } : {}) })).data; }
        catch (_err) { throw new Error('RouterOS request failed; verify router connectivity, TLS trust and API permissions.'); }
    }
    const marker = `billing-service:${config.service_id}`;
    const users = await call('get', '/ppp/secret?' + new URLSearchParams({ name: config.username, '.proplist': '.id,name,comment,service' }));
    if (!Array.isArray(users)) throw new Error('Invalid RouterOS secret lookup response.');
    const matches = users.filter(user => user.name === config.username);
    if (matches.length > 1) throw new Error('Ambiguous router username; manual review required.');
    const existing = matches[0];
    const radius = config.auth_mode === 'RADIUS';
    if (radius && !config.radius_enabled) throw new Error('NAS is not enabled for RADIUS.');
    if (radius && existing) throw new Error('A local PPP secret would shadow centralized RADIUS; remove it through a reviewed migration.');
    if (existing && (existing.comment !== marker || existing.service !== 'pppoe')) throw new Error('Router username is not owned by this billing service.');
    if (operation === 'ENABLE' || operation === 'RESTRICT') {
        const restricted=operation==='RESTRICT';
        const profile=restricted?config.restricted_profile:config.profile_name,rate=restricted?config.restricted_rate:config.expected_rate;
        if(!profile||!rate)throw new Error('Restricted renewal profile and rate must be configured.');
        const profiles = await call('get', '/ppp/profile?' + new URLSearchParams({ name: profile, '.proplist': '.id,name,only-one,rate-limit,address-list' }));
        if(restricted&&(profile===config.profile_name||!Array.isArray(profiles)||!profiles.some(p=>p.name===profile&&p['address-list']==='billing-renewal')))throw new Error('Use a separate restricted profile with address-list=billing-renewal and reviewed firewall rules.');
        if (!Array.isArray(profiles) || !profiles.some(p => p.name === profile && ['yes', 'true', true].includes(p['only-one']) && typeof p['rate-limit'] === 'string' && p['rate-limit'].toLowerCase() === rate.toLowerCase())) {
            throw new Error('A preconfigured PPP profile with matching rate-limit and only-one=yes is required.');
        }
        // RADIUS returns the correct group from billing policy; local mode changes the owned secret below.
        const fields = { name: config.username, password: decryptSecret(config.encrypted_password),
            profile, service: 'pppoe', disabled: 'no', comment: marker };
        if(!radius){if (existing) await call('patch', '/ppp/secret/' + encodeURIComponent(existing['.id']), fields);
        else await call('put', '/ppp/secret', fields);}
        // PPP profile changes take effect on reauthentication, including restoration.
        const sessions=await call('get','/ppp/active?'+new URLSearchParams({name:config.username,'.proplist':'.id,name,service'}));
        if(!Array.isArray(sessions))throw new Error('Invalid RouterOS active-session response.');
        for(const session of sessions)if(session.name===config.username&&session.service==='pppoe')await call('delete','/ppp/active/'+encodeURIComponent(session['.id']));
    } else if (operation === 'DISABLE') {
        if (existing) await call('patch', '/ppp/secret/' + encodeURIComponent(existing['.id']), { disabled: 'yes' });
        const sessions = await call('get', '/ppp/active?' + new URLSearchParams({ name: config.username, '.proplist': '.id,name,service' }));
        if (!Array.isArray(sessions)) throw new Error('Invalid RouterOS active-session response.');
        if (!radius && !existing && sessions.some(s => s.name === config.username)) throw new Error('Cannot disconnect an active session without an owned local secret.');
        for (const session of sessions) {
            if (session.name === config.username && session.service === 'pppoe') await call('delete', '/ppp/active/' + encodeURIComponent(session['.id']));
        }
    } else throw new Error('Unsupported PPPoE operation.');
}
module.exports = { applyPppoePolicy };
