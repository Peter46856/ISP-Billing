'use strict';
const express = require('express');
const crypto = require('crypto');
const { enabled } = require('../utils/tenantContext');
const invitations = require('../services/accountInvitations');
const identity = require('../services/tenantIdentity');
const { registryQuery, registryTransaction } = require('../db');
const { platformLoginLimiter, adminLimiter } = require('../middleware/rateLimiter');
const cpe = require('../services/cpe');
const router = express.Router();
router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); if (!enabled()) return res.status(503).json({ error: 'Multi-ISP mode is not enabled.' }); next(); });
function fail(res, err) { return res.status(err.status || (err.code === '23505' ? 409 : 500)).json({ error: err.status ? err.message : err.code === '23505' ? 'ISP slug or username already exists.' : 'Platform operation failed.' }); }
router.post('/login', platformLoginLimiter, async (req, res) => {
    try { const token = await identity.authenticate(req.body?.username, req.body?.password, 'SUPER_ADMIN'); return token ? res.json({ token }) : res.status(401).json({ error: 'Invalid platform credentials.' }); }
    catch (_err) { return res.status(503).json({ error: 'Platform sign-in is unavailable.' }); }
});
router.use(identity.requireRole('SUPER_ADMIN'), adminLimiter);
router.post('/password', require('../controllers/accountController').changePassword);
router.post('/users/:id/password', async (req, res) => { try { return res.json(await invitations.inviteReset(req.params.id, req.admin.uid)); } catch (err) { return fail(res, err); } });
router.get('/payment-gateway',async(_req,res)=>{try{return res.json({gateway:await require('../services/platformPayments').listGateway()});}catch(err){return fail(res,err);}});
router.put('/payment-gateway',async(req,res)=>{try{return res.json({gateway:await require('../services/platformPayments').saveGateway(req.body,req.admin.uid)});}catch(err){return fail(res,err);}});
router.get('/acs/connection',async(_req,res)=>{try{return res.json({connection:require('../services/genieAcs').safeConnection(await require('../services/genieAcs').getConnection(false))});}catch(err){return fail(res,err);}});
router.put('/acs/connection',async(req,res)=>{try{return res.json({connection:await require('../services/genieAcs').saveConnection(req.body,req.admin.uid)});}catch(err){return fail(res,err);}});
router.post('/acs/connection/test',async(_req,res)=>{try{return res.json(await require('../services/genieAcs').testConnection());}catch(err){return fail(res,err);}});
const listCpe = async (_req,res) => {
    try { return res.json({ devices: await cpe.listCpe() }); }
    catch (err) { return fail(res, err); }
};
router.get('/cpe', listCpe);
router.get('/tenants/:id/cpe-services',async(req,res)=>{try{return res.json({services:await cpe.servicesForTenant(req.params.id)});}catch(err){return fail(res,err);}});
router.post('/cpe',async(req,res)=>{try{return res.status(201).json({device:await cpe.assignCpe(req.body,req.admin.uid)});}catch(err){return fail(res,err);}});
// Compatibility aliases for older portal builds and external scripts.
router.get('/acs/devices', listCpe);
router.get('/tenants/:id/acs-services',async(req,res)=>{try{return res.json({services:await cpe.servicesForTenant(req.params.id)});}catch(err){return fail(res,err);}});
router.post('/acs/devices',async(req,res)=>{try{return res.status(201).json({device:await cpe.assignCpe(req.body,req.admin.uid)});}catch(err){return fail(res,err);}});
router.get('/tenants/:id/network-overview',async(req,res)=>{try{return res.json(await require('../services/platformNetworkVisibility').overview(req.params.id));}catch(err){return fail(res,err);}});
router.get('/tenants/:id/notification-contacts',async(req,res)=>{try{return res.json({contacts:await require('../services/platformNotifications').listContacts(req.params.id)});}catch(err){return fail(res,err);}});
router.post('/tenants/:id/notification-contacts',async(req,res)=>{try{return res.status(201).json({contact:await require('../services/platformNotifications').addContact(req.params.id,req.body,req.admin.uid)});}catch(err){return fail(res,err);}});
router.patch('/tenants/:tenantId/notification-contacts/:contactId',async(req,res)=>{try{return res.json({contact:await require('../services/platformNotifications').setContactState(req.params.tenantId,req.params.contactId,req.body?.is_active,req.admin.uid)});}catch(err){return fail(res,err);}});
router.get('/notification-outbox',async(req,res)=>{try{return res.json({messages:await require('../services/platformNotifications').listOutbox(req.query?.tenant_id||null)});}catch(err){return fail(res,err);}});
router.get('/notification-gateway',async(_req,res)=>{try{return res.json({gateway:await require('../services/africasTalkingSms').listGateway()});}catch(err){return fail(res,err);}});
router.put('/notification-gateway',async(req,res)=>{try{return res.json({gateway:await require('../services/africasTalkingSms').saveGateway(req.body,req.admin.uid)});}catch(err){return fail(res,err);}});
router.get('/whatsapp-gateway',async(_req,res)=>{try{return res.json({gateway:await require('../services/whatsappCloud').listGateway()});}catch(err){return fail(res,err);}});
router.put('/whatsapp-gateway',async(req,res)=>{try{return res.json({gateway:await require('../services/whatsappCloud').saveGateway(req.body,req.admin.uid)});}catch(err){return fail(res,err);}});
router.get('/subscription-packages', async (_req,res)=>{try{return res.json({packages:await require('../services/platformBilling').listPackages()});}catch(err){return fail(res,err);}});
router.post('/subscription-packages', async (req,res)=>{try{return res.status(201).json({package:await require('../services/platformBilling').savePackage(req.body,req.admin.uid)});}catch(err){return fail(res,err);}});
router.patch('/subscription-packages/:id', async (req,res)=>{try{return res.json({package:await require('../services/platformBilling').savePackage(req.body,req.admin.uid,req.params.id)});}catch(err){return fail(res,err);}});
router.put('/tenants/:id/subscription',async(req,res)=>{try{return res.json({subscription:await require('../services/platformBilling').assignPackage(req.params.id,req.body,req.admin.uid)});}catch(err){return fail(res,err);}});
router.post('/tenants/:id/subscription/invoices',async(req,res)=>{try{return res.status(201).json({invoice:await require('../services/platformBilling').issueCurrentInvoice(req.params.id,req.admin.uid)});}catch(err){return fail(res,err);}});
router.get('/tenants/:id/subscription',async(req,res)=>{try{return res.json(await require('../services/platformBilling').tenantSummary(req.params.id));}catch(err){return fail(res,err);}});
router.put('/tenants/:id/portal-network',async(req,res)=>{try{return res.json(await require('../services/pppoeConnection').saveNetwork(req.params.id,req.body,req.admin.uid));}catch(err){return fail(res,err);}});
router.get('/portal-networks',async(_req,res)=>{try{return res.json({networks:(await registryQuery('SELECT tenant_id,network::text FROM platform.portal_networks ORDER BY tenant_id')).rows});}catch(err){return fail(res,err);}});
router.get('/me', (req, res) => res.json({ user: req.admin }));
router.get('/tenants', async (_req, res) => {
    try { return res.json({ tenants: (await registryQuery(`SELECT t.id,t.slug,t.name,t.status,t.created_at,
        COALESCE(r.manual_hold, FALSE) AS manual_hold, COALESCE(r.admin_disabled, FALSE) AS admin_disabled
        FROM platform.tenants t LEFT JOIN platform.tenant_restrictions r ON r.tenant_id = t.id
        ORDER BY t.created_at, t.id`)).rows }); }
    catch (err) { return fail(res, err); }
});
router.post('/tenants', async (req, res) => { try { return res.status(201).json(await invitations.onboardIsp(req.body, req.admin.uid)); } catch (err) { return fail(res, err); } });
router.post('/users', async (req, res) => { try { return res.status(201).json(await invitations.inviteIsp(req.body, req.admin.uid)); } catch (err) { return fail(res, err); } });
router.get('/invitations', async (_req,res)=>{
    try{return res.json({invitations:(await registryQuery(`SELECT i.id,i.tenant_id,t.name AS tenant_name,u.username,
        i.created_at,i.expires_at,i.used_at,i.revoked_at,
        CASE WHEN i.revoked_at IS NOT NULL THEN 'CANCELLED' WHEN i.used_at IS NOT NULL THEN 'ACCEPTED'
        WHEN i.expires_at<=NOW() THEN 'EXPIRED' ELSE 'PENDING' END AS status
        FROM platform.invitations i JOIN platform.tenants t ON t.id=i.tenant_id
        LEFT JOIN platform.users u ON u.id=i.target_user_id WHERE i.role='ISP_ADMIN'
        ORDER BY i.created_at DESC,i.id DESC LIMIT 100`)).rows});}catch(err){return fail(res,err);}
});
router.post('/invitations/:id/replace',async(req,res)=>{try{return res.json(await invitations.replaceInvitation(req.params.id,req.admin.uid));}catch(err){return fail(res,err);}});
router.post('/invitations/:id/revoke',async(req,res)=>{try{return res.json(await invitations.replaceInvitation(req.params.id,req.admin.uid,true));}catch(err){return fail(res,err);}});
router.get('/users', async (_req, res) => {
    try { return res.json({ users: (await registryQuery('SELECT id,username,role,tenant_id,is_active FROM platform.users ORDER BY username')).rows }); } catch (err) { return fail(res, err); }
});
const validId = id => typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id);
router.patch('/tenants/:id', async (req, res) => {
    const hasStatus = ['ACTIVE', 'SUSPENDED'].includes(req.body?.status);
    const hasAdmin = req.body?.restriction === 'ADMIN' && typeof req.body?.enabled === 'boolean';
    if (!validId(req.params.id) || (!hasStatus && !hasAdmin)) return res.status(400).json({ error: 'Valid tenant and a manual status or administrative restriction are required.' });
    try {
        const result = await require('../services/tenantRestrictions').setTenantRestrictions(req.params.id, req.body, req.admin.uid);
        const access = await require('../services/platformBilling').accessForTenant(req.params.id);
        return res.json({ ...result, restrictions: { ...result.restrictions, arrears: access.state === 'READ_ONLY' } });
    } catch (err) { return fail(res, err); }
});
router.put('/tenants/:id/radius-token', async (req, res) => {
    const token = req.body?.token;
    if (!validId(req.params.id) || typeof token !== 'string' || token.length < 32 || token.length > 256) return res.status(400).json({ error: 'Valid tenant ID and a random token of 32-256 characters required.' });
    try {
        await registryTransaction(async client => {
            const result = await client.query('UPDATE platform.tenants SET radius_token_hash = $1 WHERE id = $2 RETURNING id', [crypto.createHash('sha256').update(token).digest('hex'), req.params.id]);
            if (!result.rowCount) throw Object.assign(new Error('ISP not found.'), { status: 404 });
            await client.query(`INSERT INTO platform.audit_log (actor_id,action,resource_id) VALUES ($1,'ROTATE_RADIUS_TOKEN',$2)`, [req.admin.uid, req.params.id]);
        }); return res.json({ configured: true });
    } catch (err) { return fail(res, err); }
});
module.exports = router;
