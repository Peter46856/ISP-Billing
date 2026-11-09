'use strict';

const { registryTransaction } = require('../db');
const { applyRestriction, effectiveTenantStatus } = require('./restrictions');

function problem(message, status = 400) { return Object.assign(new Error(message), { status }); }

function changesFromBody(body) {
    const changes = [];
    if (body?.status === 'SUSPENDED') changes.push({ code: 'MANUAL', enabled: true });
    if (body?.status === 'ACTIVE') changes.push({ code: 'MANUAL', enabled: false });
    if (body?.restriction === 'ADMIN') changes.push({ code: 'ADMIN', enabled: body.enabled === true });
    return changes;
}

async function setTenantRestrictions(tenantId, body, actor) {
    const changes = changesFromBody(body);
    const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
    if (!changes.length || reason.length < 10 || reason.length > 1000) {
        throw problem('Choose a manual or administrative restriction and a reason of 10-1000 characters.');
    }
    return registryTransaction(async client => {
        const tenant = (await client.query('SELECT id FROM platform.tenants WHERE id = $1 FOR UPDATE', [tenantId])).rows[0];
        if (!tenant) throw problem('ISP not found.', 404);
        await client.query('INSERT INTO platform.tenant_restrictions (tenant_id) VALUES ($1) ON CONFLICT (tenant_id) DO NOTHING', [tenantId]);
        const current = (await client.query('SELECT manual_hold, admin_disabled FROM platform.tenant_restrictions WHERE tenant_id = $1 FOR UPDATE', [tenantId])).rows[0];
        const next = changes.reduce(applyRestriction, current);
        await client.query('UPDATE platform.tenant_restrictions SET manual_hold = $1, admin_disabled = $2, updated_at = NOW() WHERE tenant_id = $3', [next.manual_hold, next.admin_disabled, tenantId]);
        const status = effectiveTenantStatus(next);
        const updated = (await client.query('UPDATE platform.tenants SET status = $1 WHERE id = $2 RETURNING id, slug, name, status', [status, tenantId])).rows[0];
        await client.query('UPDATE platform.users SET token_version = token_version + 1 WHERE tenant_id = $1', [tenantId]);
        await client.query(`INSERT INTO platform.audit_log (actor_id, action, resource_id, details) VALUES ($1, 'SET_ISP_RESTRICTION', $2, $3)`, [actor, tenantId, JSON.stringify({ ...next, status, reason })]);
        return { tenant: updated, restrictions: next };
    });
}

module.exports = { setTenantRestrictions, changesFromBody };
