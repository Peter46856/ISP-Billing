'use strict';
const { registryQuery } = require('../db');
const { enabled, runWithTenant } = require('../utils/tenantContext');
async function resolveTenant(req, res, next) {
    if (!enabled()) return next();
    const slug = req.params.tenantSlug || req.get('X-ISP-Slug') || req.query.isp;
    if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{1,62}$/.test(slug)) return res.status(400).json({ error: 'An ISP identifier is required. Use the ISP portal link supplied by your provider.' });
    try {
        const result = await registryQuery('SELECT id,slug,name,schema_name,legacy_config,radius_token_hash FROM platform.tenants WHERE slug = $1 AND status = $2', [slug, 'ACTIVE']);
        if (!result.rowCount) return res.status(404).json({ error: 'ISP is unavailable.' });
        req.tenant = result.rows[0];
        return runWithTenant(req.tenant, next);
    } catch (_err) { return res.status(503).json({ error: 'ISP lookup is unavailable.' }); }
}
module.exports = { resolveTenant };
