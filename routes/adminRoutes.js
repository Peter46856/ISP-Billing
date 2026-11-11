'use strict';

const express = require('express');
const {
    listPaymentEvents,
    login,
    listAllPlans,
    createPlan,
    updatePlan,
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
const { requireAdminAuth } = require('../middleware/auth');
const { adminLimiter, loginLimiter, paymentInitiationLimiter } = require('../middleware/rateLimiter');

const router = express.Router();
router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

// Unauthenticated (this IS the auth entry point), but tightly rate-limited.
router.post('/login', loginLimiter, login);

// Everything below requires a valid admin JWT.
router.use(requireAdminAuth, adminLimiter);
// Delinquent ISPs can inspect records and change their password, but cannot
// modify the ISP workspace. Network sessions and workers are unaffected.
router.use((req,res,next)=>{
    if(req.admin.platform_access==='READ_ONLY' && !['GET','HEAD'].includes(req.method) && !['/password','/platform-subscription/payment-intents'].includes(req.path)){
        return res.status(403).json({error:'This ISP workspace is read-only because the platform subscription is overdue. Pay the software invoice to restore administration access.'});
    }
    return next();
});
router.post('/password', require('../controllers/accountController').changePassword);
router.get('/me', (req, res) => res.json({ user: req.admin, tenant: req.tenant ? { id: req.tenant.id, name: req.tenant.name, slug: req.tenant.slug } : null }));
router.get('/platform-subscription',async(req,res)=>{try{return res.json(await require('../services/platformBilling').tenantSummary(req.admin.tenant_id));}catch(_err){return res.status(503).json({error:'Could not load platform subscription.'});}});
router.post('/platform-subscription/payment-intents',paymentInitiationLimiter,async(req,res)=>{try{return res.status(202).json(await require('../services/platformPayments').initiate(req.admin.tenant_id,req.body?.phone));}catch(err){return res.status(err.status||503).json({error:err.status?err.message:'Could not start platform payment.'});}});
router.get('/acs/devices',async(req,res)=>{try{return res.json({devices:await require('../services/genieAcs').listDevices(req.admin.tenant_id)});}catch(_err){return res.status(503).json({error:'Could not load CPE devices.'});}});
router.post('/acs/devices/:id/actions',async(req,res)=>{try{return res.status(202).json(await require('../services/genieAcs').requestAction(req.params.id,req.admin.tenant_id,req.body?.action,req.body?.reason,req.admin.uid));}catch(err){return res.status(err.status||503).json({error:err.status?err.message:'Could not queue CPE action.'});}});

router.post('/billing-receipts', invoices.receipt);
router.get('/subscribers/:id/receipts', invoices.receipts);
router.post('/invoices/:id/allocations', invoices.allocate);
router.get('/invoices/:id/allocations', invoices.allocations);
router.post('/invoices', invoices.issue);
router.get('/invoices/:id', invoices.get);
router.get('/subscribers/:id/invoices', invoices.list);

router.get('/paybill-payments',async(_req,res)=>{try{return res.json({payments:(await require('../db').query('SELECT id,receipt_number,account_reference,amount_minor::text,status,service_id,created_at FROM mpesa_c2b_payments ORDER BY created_at DESC LIMIT 100')).rows});}catch(_err){return res.status(503).json({error:'Could not load PayBill payments.'});}});
router.post('/paybill-payments/:id/match',async(req,res)=>{try{return res.json({payment:await require('../services/c2bPayments').matchPayment(req.params.id,req.body,req.admin.sub)});}catch(err){return res.status(err.status||500).json({error:err.status?err.message:'Payment matching failed.'});}});
router.put('/services/:id/billing-policy',async(req,res)=>{try{return res.json(await require('../services/serviceBilling').savePolicy(req.params.id,req.body,req.admin.sub));}catch(err){return res.status(err.status||500).json({error:err.status?err.message:'Billing policy update failed.'});}});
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
router.get('/routers/:id/setup.rsc', network.downloadSetupScript);
router.get('/routers/:id/radius-events', radiusRecovery.listNasEvents);
router.post('/services/:id/network', network.configureService);
router.get('/services/:id/network', network.getServiceNetwork);
router.post('/services/:id/network-state', network.requestServiceState);

router.post('/subscribers', subscribers.createSubscriber);
router.get('/subscribers', subscribers.listSubscribers);
router.get('/subscribers/:id', subscribers.getSubscriber);
router.post('/subscribers/:id/services', subscribers.createService);
router.post('/services/:id/vouchers', subscribers.linkVoucher);
router.get('/services/:id/vouchers', subscribers.listServiceVouchers);

router.get('/gateways', settings.listGateways);
router.put('/gateways/:providerName', settings.saveGateway);

router.get('/plans', listAllPlans);
router.post('/plans', createPlan);
router.patch('/plans/:id', updatePlan);

router.get('/payment-events', listPaymentEvents);
router.post('/payment-events/:id/resolve', resolvePaymentEvent);
router.post('/settlement-imports', createSettlementImport);
router.get('/settlement-imports/:id/entries', listSettlementEntries);
router.get('/transactions', listTransactions);
router.post('/transactions/:id/mpesa-query', checkMpesaStatus);
router.get('/transactions/:id/status-checks', listStatusChecks);
router.get('/provisioning-queue', listProvisioningQueue);

module.exports = router;
