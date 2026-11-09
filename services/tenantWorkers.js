'use strict';
const { registryQuery } = require('../db');
const { enabled, currentTenant, runWithTenant } = require('../utils/tenantContext');
async function forEachTenant(task) {
    if (!enabled() || currentTenant()) return task();
    const tenants = await registryQuery("SELECT id,slug,name,schema_name,legacy_config,radius_token_hash FROM platform.tenants WHERE status = 'ACTIVE' ORDER BY id");
    const failures = [];
    for (const tenant of tenants.rows) {
        try { await runWithTenant(tenant, task); }
        catch (_err) { failures.push(tenant.slug); }
    }
    if (failures.length) throw new Error('Worker passes failed for ISPs: ' + failures.join(', '));
}
module.exports = { forEachTenant };
