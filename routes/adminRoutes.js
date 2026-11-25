'use strict';

const express = require('express');
const {
    listPaymentEvents,
    login,
    listAllPlans,
    createPlan,
    updatePlan,
    deletePlan,
    restorePlan,
    listTransactions,
    listProvisioningQueue,
} = require('../controllers/adminController');
const { checkMpesaStatus, listStatusChecks, resolvePaymentEvent, createSettlementImport, listSettlementEntries } = require('../controllers/reconciliationController');
const invoices = require('../controllers/invoiceController');
const radiusRecovery = require('../controllers/radiusRecoveryController');
const radius = require('../controllers/radiusController');
const settings = require('../controllers/ispSettingsController');
const network = require('../controllers/networkController');
const subscribers = require('../controllers/subscriberController');
const reports = require('../controllers/reportController');
const { requireAdminAuth } = require('../middleware/auth');
const { requirePermission, requireIspAdmin } = require('../middleware/permissions');
const { permissionFor, ALL_PERMISSIONS } = require('../services/adminPermissions');
const invitations = require('../services/accountInvitations');
const ispStaff = require('../services/ispStaff');
const { adminLimiter, loginLimiter, paymentInitiationLimiter } = require('../middleware/rateLimiter');
const cpe = require('../services/cpe');
const parity = require('../controllers/entityParityController');

const router = express.Router();
router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

// Unauthenticated (this IS the auth entry point), but tightly rate-limited.
router.post('/login', loginLimiter, login);

// Everything below requires a valid admin JWT.
router.use(requireAdminAuth, adminLimiter);
// Staff accounts are denied by default. New routes must be classified in
// services/adminPermissions.js or they stay unavailable to staff.
router.use((req, res, next) => requirePermission(permissionFor(req.method, req.path))(req, res, next));
// Delinquent ISPs can inspect records and change their password, but cannot
// modify the ISP workspace. Network sessions and workers are unaffected.
router.use((req,res,next)=>{
    if(req.admin.platform_access==='READ_ONLY' && !['GET','HEAD'].includes(req.method) && !['/password','/platform-subscription/payment-intents'].includes(req.path)){
        return res.status(403).json({error:'This ISP workspace is read-only because the platform subscription is overdue. Pay the software invoice to restore administration access.'});
    }
    return next();
});
router.post('/password', require('../controllers/accountController').changePassword);
router.get('/me', (req, res) => res.json({ user: req.admin, tenant: req.tenant ? { id: req.tenant.id, name: req.tenant.name, slug: req.tenant.slug } : null, capabilities: ALL_PERMISSIONS }));
router.get('/platform-subscription',async(req,res)=>{try{return res.json(await require('../services/platformBilling').tenantSummary(req.admin.tenant_id));}catch(_err){return res.status(503).json({error:'Could not load platform subscription.'});}});
router.post('/platform-subscription/payment-intents',paymentInitiationLimiter,async(req,res)=>{try{return res.status(202).json(await require('../services/platformPayments').initiate(req.admin.tenant_id,req.body?.phone));}catch(err){return res.status(err.status||503).json({error:err.status?err.message:'Could not start platform payment.'});}});
const listCpe = async (req,res) => {
    try { return res.json({ devices: await cpe.listCpe(req.admin.tenant_id, req.query.include_archived === 'true') }); }
    catch (_err) { return res.status(503).json({ error: 'Could not load CPE devices.' }); }
};
const requestCpeAction = async (req,res) => {
    try { return res.status(202).json(await cpe.requestCpeAction(req.params.id, req.admin.tenant_id, req.body?.action, req.body?.reason, req.admin.uid)); }
    catch (err) { return res.status(err.status || 503).json({ error: err.status ? err.message : 'Could not queue CPE action.' }); }
};
const removeCpe = async (req,res) => {
    try { return res.json(await cpe.removeCpe(req.params.id, req.admin.tenant_id, req.body?.reason, req.body?.confirm, req.admin.uid)); }
    catch (err) { return res.status(err.status || 503).json({ error: err.status ? err.message : 'Could not remove CPE.' }); }
};
router.get('/cpe', listCpe);
router.post('/cpe/:id/actions', requestCpeAction);
router.delete('/cpe/:id', removeCpe);
// Compatibility aliases for older portal builds and external scripts.
router.get('/acs/devices', listCpe);
router.post('/acs/devices/:id/actions', requestCpeAction);
router.delete('/acs/devices/:id', removeCpe);

router.post('/billing-receipts', invoices.receipt);
router.get('/subscribers/:id/receipts', invoices.receipts);
router.post('/billing-receipts/:id/reverse', invoices.reverseReceiptEntry);
router.post('/allocations/:id/reverse', invoices.reverseAllocationEntry);
router.post('/invoices/:id/allocations', invoices.allocate);
router.get('/invoices/:id/allocations', invoices.allocations);
router.post('/invoices', invoices.issue);
router.get('/invoices/:id', invoices.get);
router.get('/invoices/:id/items', invoices.items);
router.get('/subscribers/:id/invoices', invoices.list);
router.post('/credit-notes', invoices.issueCredit);
router.get('/invoices/:id/credit-notes', invoices.invoiceCredits);
router.get('/subscribers/:id/credit-notes', invoices.subscriberCredits);

router.get('/customer-balances', parity.customerBalances);
router.get('/service-connections', parity.serviceConnections);
router.get('/expenses', parity.listExpenses);
router.get('/expenses/totals', parity.expenseTotals);
router.post('/expenses', parity.createExpense);
router.get('/support-tickets', parity.listTickets);
router.post('/support-tickets', parity.createTicket);
router.get('/support-tickets/:id', parity.getTicket);
router.post('/support-tickets/:id/messages', parity.addTicketMessage);
router.patch('/support-tickets/:id/status', parity.updateTicketStatus);
router.post('/support-tickets/:id/archive', parity.archiveTicket);
router.post('/support-tickets/:id/restore', parity.restoreTicket);
router.get('/traffic-logs', parity.listTraffic);

router.get('/paybill-payments',require('../controllers/paybillController').list);
router.post('/paybill-payments/:id/match',async(req,res)=>{try{return res.json({payment:await require('../services/c2bPayments').matchPayment(req.params.id,req.body,req.admin.sub)});}catch(err){return res.status(err.status||500).json({error:err.status?err.message:'Payment matching failed.'});}});
router.put('/services/:id/billing-policy',async(req,res)=>{try{return res.json(await require('../services/serviceBilling').savePolicy(req.params.id,req.body,req.admin.sub));}catch(err){return res.status(err.status||500).json({error:err.status?err.message:'Billing policy update failed.'});}});
router.delete('/services/:id/billing-policy',async(req,res)=>{try{return res.json(await require('../services/serviceBilling').deletePolicy(req.params.id,req.body,req.admin.sub));}catch(err){return res.status(err.status||500).json({error:err.status?err.message:'Billing policy reset failed.'});}});
router.put('/services/:id/restrictions',async(req,res)=>{try{return res.json(await require('../services/serviceBilling').setServiceRestriction(req.params.id,req.body,req.admin.sub));}catch(err){return res.status(err.status||500).json({error:err.status?err.message:'Service restriction update failed.'});}});
router.get('/services/:id/billing-policy',async(req,res)=>{try{if(!/^[a-f0-9-]{36}$/i.test(req.params.id))return res.status(400).json({error:'Invalid service ID.'});return res.json({policy:(await require('../db').query('SELECT * FROM service_billing_policies WHERE service_id=$1',[req.params.id])).rows[0]||null});}catch(_err){return res.status(503).json({error:'Could not load billing policy.'});}});
router.get('/setup-status', settings.setupStatus);
router.patch('/routers/:id', settings.updateRouter);
router.post('/routers/:id/test', settings.testRouter);
router.post('/routers/:id/hotspot', settings.useHotspotRouter);
router.post('/gateways/:providerName/test', settings.testMpesa);
router.post('/routers', network.createNas);
router.post('/routers/:id/radius', radius.enableRadiusNas);
router.get('/services/:id/sessions', radius.listSessions);
router.get('/fraud-alerts', require('../controllers/fraudController').list);
router.post('/fraud-alerts/:id/resolve', require('../controllers/fraudController').resolve);
router.put('/services/:id/radius-policy', radiusRecovery.setPolicy);
router.get('/services/:id/login-reservations', radiusRecovery.listReservations);
router.post('/radius-sessions/:id/close-stale', radiusRecovery.closeStaleSession);
router.get('/routers', network.listNas);
router.delete('/routers/:id', network.deleteNas);
router.post('/routers/:id/restore', network.restoreNas);
router.get('/routers/:id/setup.rsc', network.downloadSetupScript);
router.get('/routers/:id/radius-events', radiusRecovery.listNasEvents);
router.post('/services/:id/network', network.configureService);
router.patch('/services/:id/network', network.updateServiceNetwork);
router.delete('/services/:id/network', network.deleteServiceNetwork);
router.get('/services/:id/network', network.getServiceNetwork);
router.post('/services/:id/network-state', network.requestServiceState);

router.post('/subscribers', subscribers.createSubscriber);
router.get('/subscribers', subscribers.listSubscribers);
router.get('/subscribers/:id', subscribers.getSubscriber);
router.patch('/subscribers/:id', subscribers.updateSubscriber);
router.delete('/subscribers/:id', subscribers.deleteSubscriber);
router.post('/subscribers/:id/restore', subscribers.restoreSubscriber);
router.get('/subscribers/:id/notifications', subscribers.notifications);
router.post('/subscribers/:id/services', subscribers.createService);
router.patch('/services/:id', subscribers.updateService);
router.delete('/services/:id', subscribers.deleteService);
router.post('/services/:id/restore', subscribers.restoreService);
router.post('/services/:id/vouchers', subscribers.linkVoucher);
router.get('/services/:id/vouchers', subscribers.listServiceVouchers);
router.post('/vouchers/:id/revoke', subscribers.revokeVoucher);
router.post('/notifications/:id/cancel', subscribers.cancelNotification);
router.delete('/notifications/:id', subscribers.deleteNotification);

router.get('/gateways', settings.listGateways);
router.put('/gateways/:providerName', settings.saveGateway);
router.delete('/gateways/:providerName', settings.deleteGateway);

router.get('/plans', listAllPlans);
router.post('/plans', createPlan);
router.patch('/plans/:id', updatePlan);
router.delete('/plans/:id', deletePlan);
router.post('/plans/:id/restore', restorePlan);

router.get('/payment-events', listPaymentEvents);
router.post('/payment-events/:id/resolve', resolvePaymentEvent);
router.post('/settlement-imports', createSettlementImport);
router.get('/settlement-imports/:id/entries', listSettlementEntries);
router.get('/transactions', listTransactions);
router.get('/reports/summary', reports.summary);
router.get('/reports/export', reports.download);
router.post('/transactions/:id/mpesa-query', checkMpesaStatus);
router.get('/transactions/:id/status-checks', listStatusChecks);
router.get('/provisioning-queue', listProvisioningQueue);

// ISP staff management is available only to the tenant's full administrator.
const staffGuard = [requireIspAdmin, (req, res, next) => req.admin.tenant_id ? next() : res.status(503).json({ error: 'Staff accounts require multi-ISP mode.' })];
const staffFail = (res, err) => res.status(err.status || (err.code === '23505' ? 409 : 500))
    .json({ error: err.status ? err.message : err.code === '23505' ? 'That username is already in use.' : 'Staff operation failed.' });
router.get('/staff', ...staffGuard, async (req, res) => {
    try { return res.json({ staff: await ispStaff.list(req.admin.tenant_id) }); }
    catch (err) { return staffFail(res, err); }
});
router.post('/staff', ...staffGuard, async (req, res) => {
    try {
        return res.status(201).json(await invitations.inviteStaff({ tenant_id: req.admin.tenant_id, permissions: req.body?.permissions }, req.admin.uid));
    } catch (err) { return staffFail(res, err); }
});
router.patch('/staff/:id', ...staffGuard, async (req, res) => {
    try { return res.json({ staff: await ispStaff.update(req.admin.tenant_id, req.params.id, req.body, req.admin.uid) }); }
    catch (err) { return staffFail(res, err); }
});
router.post('/staff/:id/password', ...staffGuard, async (req, res) => {
    try { return res.json(await invitations.inviteStaffReset(req.admin.tenant_id, req.params.id, req.admin.uid)); }
    catch (err) { return staffFail(res, err); }
});

module.exports = router;
