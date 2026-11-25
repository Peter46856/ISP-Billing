'use strict';
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { registryQuery, registryTransaction, migrateTenant } = require('../db');
const config = require('../config/env');
const { runWithTenant } = require('../utils/tenantContext');
function problem(message, status = 400) { return Object.assign(new Error(message), { status }); }
const userPattern = /^[a-z0-9][a-z0-9._@-]{2,99}$/;
async function recordLogin(userId) {
    await registryQuery('UPDATE platform.users SET last_login_at = NOW() WHERE id = $1', [userId]).catch(() => {});
}
async function authenticate(username, password, role) {
    if (typeof username !== 'string' || typeof password !== 'string' || Buffer.byteLength(password) > 72) return null;
    const result = await registryQuery(`SELECT u.*, t.slug, t.name AS tenant_name, t.schema_name, t.status AS tenant_status, t.legacy_config
        FROM platform.users u LEFT JOIN platform.tenants t ON t.id = u.tenant_id WHERE u.username = $1`, [username.trim().toLowerCase()]);
    const user = result.rows[0];
    if (!user || !user.is_active || user.role !== role || (user.tenant_id && user.tenant_status !== 'ACTIVE') || !await bcrypt.compare(password, user.password_hash)) return null;
    await recordLogin(user.id);
    return signIspToken(user);
}
function signIspToken(user) {
    return jwt.sign({ sub: user.username, uid: user.id, role: user.role, tid: user.tenant_id, ver: user.token_version }, config.auth.jwtSecret,
        { expiresIn: config.auth.jwtExpiresIn, issuer: 'hotspot-platform', audience: 'hotspot-admin' });
}
async function authenticateIsp(username, password) {
    if (typeof username !== 'string' || typeof password !== 'string' || Buffer.byteLength(password) > 72) return null;
    const result = await registryQuery(`SELECT u.*, t.slug, t.name AS tenant_name, t.schema_name, t.status AS tenant_status, t.legacy_config
        FROM platform.users u LEFT JOIN platform.tenants t ON t.id = u.tenant_id WHERE u.username = $1`, [username.trim().toLowerCase()]);
    const user = result.rows[0];
    if (!user || !user.is_active || !['ISP_ADMIN', 'ISP_STAFF'].includes(user.role) || !user.tenant_id ||
        user.tenant_status !== 'ACTIVE' || !await bcrypt.compare(password, user.password_hash)) return null;
    await recordLogin(user.id);
    return signIspToken(user);
}
function authorize(roles, loadPermissions = false) {
    return async (req, res, next) => {
        try {
            const header = req.get('Authorization') || '';
            if (!header.startsWith('Bearer ')) return res.status(401).json({ error: 'Sign in to continue.' });
            const claims = jwt.verify(header.slice(7), config.auth.jwtSecret, { issuer: 'hotspot-platform', audience: 'hotspot-admin', algorithms: ['HS256'] });
            if (!roles.includes(claims.role) || typeof claims.uid !== 'string') return res.status(403).json({ error: 'This account cannot access this portal.' });
            const result = await registryQuery(`SELECT u.id, u.username, u.role, u.tenant_id, u.is_active, u.token_version,
                t.slug, t.name, t.schema_name, t.status, t.legacy_config
                FROM platform.users u LEFT JOIN platform.tenants t ON t.id = u.tenant_id WHERE u.id = $1`, [claims.uid]);
            const user = result.rows[0];
            if (!user || !user.is_active || !roles.includes(user.role) || user.token_version !== claims.ver || user.tenant_id !== claims.tid) return res.status(401).json({ error: 'Session is no longer valid.' });
            if (['ISP_ADMIN', 'ISP_STAFF'].includes(user.role)) {
                if (user.status !== 'ACTIVE') return res.status(403).json({ error: 'This ISP account is suspended.' });
                const platformAccess = await require('./platformBilling').accessForTenant(user.tenant_id);
                const permissions = user.role === 'ISP_STAFF' && loadPermissions
                    ? (await registryQuery('SELECT permission FROM platform.user_permissions WHERE user_id=$1 ORDER BY permission', [user.id])).rows.map(row => row.permission)
                    : null;
                req.admin = { sub: user.username, uid: user.id, role: user.role, tenant_id: user.tenant_id, platform_access: platformAccess.state, permissions };
                req.tenant = { id: user.tenant_id, slug: user.slug, name: user.name, schema_name: user.schema_name, legacy_config: user.legacy_config };
                return runWithTenant(req.tenant, next);
            }
            req.admin = { sub: user.username, uid: user.id, role: user.role, tenant_id: user.tenant_id, platform_access: 'ACTIVE', permissions: null };
            return next();
        } catch (err) {
            if (err.name === 'JsonWebTokenError' || err.name === 'TokenExpiredError' || err.code === '22P02') return res.status(401).json({ error: 'Invalid or expired session.' });
            return res.status(503).json({ error: 'Account verification is unavailable.' });
        }
    };
}
function requireRole(role) { return authorize(Array.isArray(role) ? role : [role]); }
function requireIspAuth() { return authorize(['ISP_ADMIN', 'ISP_STAFF'], true); }
async function createTenant(body, actor) {
    const { name, slug, username, password } = body || {};
    if (typeof name !== 'string' || !name.trim() || name.length > 200 || typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{1,62}$/.test(slug) ||
        typeof username !== 'string' || !userPattern.test(username) || typeof password !== 'string' || password.length < 12 || Buffer.byteLength(password) > 72) throw problem('Provide name, lowercase ISP slug/username, and a password of 12-72 bytes.');
    const hash = await bcrypt.hash(password, 12), id = crypto.randomUUID(), schema = 'isp_' + id.replace(/-/g, '');
    return registryTransaction(async client => {
        const tenant = (await client.query(`INSERT INTO platform.tenants (id,slug,name,schema_name) VALUES ($1,$2,$3,$4) RETURNING id,slug,name,status,created_at`, [id, slug, name.trim(), schema])).rows[0];
        await migrateTenant(client, schema);
        await client.query(`INSERT INTO platform.users (tenant_id,username,password_hash,role) VALUES ($1,$2,$3,'ISP_ADMIN')`, [id, username, hash]);
        await client.query(`INSERT INTO platform.audit_log (actor_id,action,resource_id,details) VALUES ($1,'CREATE_ISP',$2,$3)`, [actor, id, JSON.stringify({ slug, username })]);
        return tenant;
    });
}
async function addIspAdmin(body, actor) {
    const { tenant_id, username, password } = body || {};
    if (typeof tenant_id !== 'string' || !/^[a-f0-9-]{36}$/i.test(tenant_id) || typeof username !== 'string' || !userPattern.test(username) || typeof password !== 'string' || password.length < 12 || Buffer.byteLength(password) > 72) throw problem('Valid tenant ID, lowercase username and password of 12-72 bytes required.');
    const hash = await bcrypt.hash(password, 12);
    return registryTransaction(async client => {
        const tenant = await client.query('SELECT id FROM platform.tenants WHERE id = $1 FOR SHARE', [tenant_id]);
        if (!tenant.rowCount) throw problem('ISP not found.', 404);
        const result = await client.query(`INSERT INTO platform.users (tenant_id,username,password_hash,role) VALUES ($1,$2,$3,'ISP_ADMIN') RETURNING id,username,tenant_id,role,is_active`, [tenant_id, username, hash]);
        await client.query(`INSERT INTO platform.audit_log (actor_id,action,resource_id,details) VALUES ($1,'CREATE_ISP_ADMIN',$2,$3)`, [actor, result.rows[0].id, JSON.stringify({ tenant_id, username })]);
        return result.rows[0];
    });
}
async function changeOwnPassword(userId, oldPassword, password) {
    if (typeof oldPassword !== 'string' || Buffer.byteLength(oldPassword) > 72 || typeof password !== 'string' || password.length < 12 || Buffer.byteLength(password) > 72) throw problem('Current password and a new password of 12-72 bytes required.');
    const hash = await bcrypt.hash(password, 12);
    return registryTransaction(async client => {
        const result = await client.query('SELECT password_hash FROM platform.users WHERE id = $1 AND is_active = TRUE FOR UPDATE', [userId]);
        if (!result.rowCount || !await bcrypt.compare(oldPassword, result.rows[0].password_hash)) throw problem('Current password is incorrect.', 403);
        await client.query('UPDATE platform.users SET password_hash = $1, token_version = token_version + 1 WHERE id = $2', [hash, userId]);
        await client.query(`INSERT INTO platform.audit_log (actor_id,action,resource_id) VALUES ($1,'CHANGE_PASSWORD',$1)`, [userId]);
    });
}
async function resetIspPassword(userId, password, actor) {
    if (typeof userId !== 'string' || !/^[a-f0-9-]{36}$/i.test(userId) || typeof password !== 'string' || password.length < 12 || Buffer.byteLength(password) > 72) throw problem('Valid user and new password of 12-72 bytes required.');
    const hash = await bcrypt.hash(password, 12);
    return registryTransaction(async client => {
        const result = await client.query("UPDATE platform.users SET password_hash = $1, token_version = token_version + 1 WHERE id = $2 AND role = 'ISP_ADMIN' RETURNING id", [hash, userId]);
        if (!result.rowCount) throw problem('ISP administrator not found.', 404);
        await client.query(`INSERT INTO platform.audit_log (actor_id,action,resource_id) VALUES ($1,'RESET_ISP_PASSWORD',$2)`, [actor, userId]);
    });
}
module.exports = { authenticate, authenticateIsp, requireRole, requireIspAuth, createTenant, addIspAdmin, changeOwnPassword, resetIspPassword };
