'use strict';
const { query, withTransaction } = require('../db');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const problem = (message, status) => Object.assign(new Error(message), { status });
async function list(_req,res) {
    try {
        const result = await query(`SELECT a.id,a.alert_type,a.status,a.created_at,a.resolved_at,a.resolved_by,a.resolution_reason,
          s.service_reference,sub.display_name,c.username FROM radius_fraud_alerts a
          JOIN subscriber_services s ON s.id=a.service_id JOIN subscribers sub ON sub.id=s.subscriber_id
          LEFT JOIN service_network_configs c ON c.service_id=s.id ORDER BY (a.status='OPEN') DESC,a.created_at DESC LIMIT 200`);
        return res.json({ alerts: result.rows });
    } catch (_err) { return res.status(503).json({ error: 'Could not load fraud alerts.' }); }
}
async function resolve(req,res) {
    const reason = req.body?.reason;
    if (!uuid.test(req.params.id) || typeof reason !== 'string' || reason.trim().length < 10 || reason.length > 1000) return res.status(400).json({ error: 'Alert ID and resolution reason of 10–1000 characters required.' });
    try {
        await withTransaction(async client => {
            const alert = await client.query(`SELECT id,service_id,status FROM radius_fraud_alerts WHERE id=$1 FOR UPDATE`, [req.params.id]);
            if (!alert.rowCount) throw problem('Fraud alert not found.',404);
            if (alert.rows[0].status !== 'OPEN') throw problem('This alert is already resolved.',409);
            await client.query(`UPDATE radius_fraud_alerts SET status='RESOLVED',resolved_at=NOW(),resolved_by=$1,resolution_reason=$2 WHERE id=$3`, [req.admin.sub,reason.trim(),req.params.id]);
            await client.query(`INSERT INTO admin_audit_log(admin_username,action,resource_type,resource_id,details_json,ip_address) VALUES($1,'RESOLVE_RADIUS_FRAUD_ALERT','radius_fraud_alerts',$2,$3,$4)`,[req.admin.sub,req.params.id,JSON.stringify({service_id:alert.rows[0].service_id,reason:reason.trim()}),req.ip]);
        });
        return res.json({ resolved: true });
    } catch (err) { return res.status(err.status||500).json({ error: err.status ? err.message : 'Could not resolve fraud alert.' }); }
}
module.exports = { list, resolve };
