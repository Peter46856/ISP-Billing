'use strict';

const { registryQuery } = require('../db');
const validId = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9-]{36}$/i.test(value);
const problem = (message, status = 400) => Object.assign(new Error(message), { status });
function schemaName(value) {
    if (value !== 'public' && !/^isp_[a-f0-9]{32}$/.test(value)) throw new Error('Invalid tenant schema.');
    return '"' + value + '"';
}
async function overview(tenantId) {
    if (!validId(tenantId)) throw problem('Invalid ISP.');
    const tenant = (await registryQuery('SELECT id,name,slug,schema_name FROM platform.tenants WHERE id=$1', [tenantId])).rows[0];
    if (!tenant) throw problem('ISP not found.', 404);
    const schema = schemaName(tenant.schema_name);
    const counts = (await registryQuery(`SELECT
      (SELECT COUNT(*)::int FROM ${schema}.subscribers) AS subscribers,
      (SELECT COUNT(*)::int FROM ${schema}.hotspot_users WHERE is_active=TRUE AND expires_at>NOW()) AS active_hotspot_vouchers,
      (SELECT COUNT(*)::int FROM ${schema}.subscriber_services WHERE access_type='PPPOE' AND status='ACTIVE') AS active_pppoe_services,
      (SELECT COUNT(*)::int FROM ${schema}.radius_sessions WHERE stopped_at IS NULL AND last_event_at>NOW()-interval '10 minutes') AS live_pppoe_sessions`)).rows[0];
    const sessions = (await registryQuery(`SELECT ss.service_reference,sub.display_name,rs.username,rs.framed_ip::text AS framed_ip,
      rs.started_at,rs.last_event_at,nas.name AS router_name
      FROM ${schema}.radius_sessions rs
      JOIN ${schema}.subscriber_services ss ON ss.id=rs.service_id
      JOIN ${schema}.subscribers sub ON sub.id=ss.subscriber_id
      JOIN ${schema}.network_access_servers nas ON nas.id=rs.nas_id
      WHERE rs.stopped_at IS NULL AND rs.last_event_at>NOW()-interval '10 minutes'
      ORDER BY rs.last_event_at DESC LIMIT 200`)).rows;
    return { tenant: { id: tenant.id, name: tenant.name, slug: tenant.slug }, counts, sessions };
}
module.exports = { overview };
