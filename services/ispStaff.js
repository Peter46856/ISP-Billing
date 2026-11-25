'use strict';

/**
 * services/ispStaff.js
 *
 * ISP-scoped staff accounts. An ISP_ADMIN can grant a precise set of
 * capabilities, disable a staff account and issue a one-time recovery link.
 * Staff accounts are never deleted: their audit and platform history stays.
 */

const { registryQuery, registryTransaction } = require('../db');
const { validatePermissions } = require('./adminPermissions');
const problem = (message, status = 400) => Object.assign(new Error(message), { status });
const validId = id => typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id);

async function list(tenantId) {
    if (!validId(tenantId)) throw problem('Invalid ISP.', 404);
    const result = await registryQuery(`SELECT u.id, u.username, u.is_active, u.created_at, u.last_login_at, u.token_version,
        COALESCE(array_agg(p.permission ORDER BY p.permission) FILTER (WHERE p.permission IS NOT NULL), '{}') AS permissions
        FROM platform.users u LEFT JOIN platform.user_permissions p ON p.user_id = u.id
        WHERE u.tenant_id = $1 AND u.role = 'ISP_STAFF'
        GROUP BY u.id ORDER BY u.created_at DESC, u.id DESC`, [tenantId]);
    return result.rows;
}

async function update(tenantId, userId, body, actor) {
    if (!validId(tenantId) || !validId(userId)) throw problem('Invalid staff account.', 404);
    const reason = body && body.reason;
    if (typeof reason !== 'string' || reason.trim().length < 10 || reason.length > 1000) throw problem('Provide a reason of 10-1000 characters.');
    const hasPermissions = body && Object.prototype.hasOwnProperty.call(body, 'permissions');
    const hasActive = body && typeof body.is_active === 'boolean';
    if (!hasPermissions && !hasActive) throw problem('Provide permissions or an active state.');
    const permissions = hasPermissions ? validatePermissions(body.permissions) : null;
    return registryTransaction(async client => {
        const user = (await client.query("SELECT id, username FROM platform.users WHERE id=$1 AND tenant_id=$2 AND role='ISP_STAFF' FOR UPDATE", [userId, tenantId])).rows[0];
        if (!user) throw problem('Staff account not found.', 404);
        if (typeof body.confirm !== 'string' || body.confirm.trim() !== user.username) throw problem('Type the staff username exactly to confirm.');
        if (permissions) {
            await client.query('DELETE FROM platform.user_permissions WHERE user_id=$1', [userId]);
            for (const permission of permissions) await client.query('INSERT INTO platform.user_permissions (user_id, permission) VALUES ($1, $2)', [userId, permission]);
        }
        if (hasActive) await client.query('UPDATE platform.users SET is_active=$1, token_version=token_version+1 WHERE id=$2', [body.is_active, userId]);
        else await client.query('UPDATE platform.users SET token_version=token_version+1 WHERE id=$1', [userId]);
        await client.query(`INSERT INTO platform.audit_log (actor_id,action,resource_id,details) VALUES ($1,'UPDATE_ISP_STAFF',$2,$3)`,
            [actor, userId, JSON.stringify({ reason, permissions, is_active: hasActive ? body.is_active : undefined })]);
        return { id: userId, updated: true };
    });
}

module.exports = { list, update };
