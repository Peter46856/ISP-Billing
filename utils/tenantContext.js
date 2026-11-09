'use strict';
const { AsyncLocalStorage } = require('async_hooks');
const storage = new AsyncLocalStorage();
const enabled = () => process.env.TENANCY_ENABLED === 'true';
function currentTenant() { return storage.getStore(); }
function runWithTenant(tenant, fn) {
    if (!tenant || !/^(public|isp_[a-f0-9]{32})$/.test(tenant.schema_name)) throw new Error('Invalid trusted tenant context.');
    return storage.run(Object.freeze({ ...tenant }), fn);
}
function requireTenant() {
    const tenant = currentTenant();
    if (enabled() && !tenant) throw new Error('Tenant context is required for business data access.');
    return tenant;
}
module.exports = { enabled, currentTenant, runWithTenant, requireTenant };
