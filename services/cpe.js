'use strict';

/**
 * CPE inventory and TR-069/ACS binding lifecycle.
 *
 * A CPE is the physical customer-premises device and its assignment to one
 * PPPoE service. The TR-069/ACS binding is a separate management channel that
 * points at the same inventory row through `platform.acs_devices.cpe_id`.
 * Keeping them apart means device identity and service history survive an ACS
 * re-map, and a CPE can exist in inventory without an active ACS connection.
 */

const { registryQuery, registryTransaction } = require('../db');
const { requireReason } = require('../utils/recordManagement');
const acs = require('./genieAcs');

const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const problem = (message, status = 400) => Object.assign(new Error(message), { status });
const tenantSchema = schema => {
    if (!/^isp_[a-f0-9]{32}$/.test(schema) && schema !== 'public') throw new Error('Invalid ISP schema.');
    return schema;
};

function cpeRow(row) {
    return {
        id: row.id,
        tenant_id: row.tenant_id,
        tenant_name: row.tenant_name,
        service_id: row.service_id,
        label: row.label,
        manufacturer: row.manufacturer,
        model: row.model,
        serial_number: row.serial_number,
        assigned_at: row.assigned_at,
        archived_at: row.archived_at,
        created_at: row.created_at,
        acs_binding_id: row.acs_binding_id || null,
        acs_device_id: row.acs_device_id || null,
        last_inform: row.last_inform || null,
    };
}

async function listCpe(tenantId = null, includeArchived = false) {
    if (tenantId && !uuid(tenantId)) throw problem('Invalid ISP.');
    const filters = [];
    const values = [];
    if (tenantId) { values.push(tenantId); filters.push(`d.tenant_id=$${values.length}`); }
    if (!includeArchived) filters.push('d.archived_at IS NULL');
    const rows = (await registryQuery(`SELECT d.id,d.tenant_id,t.name AS tenant_name,d.service_id,d.label,
        d.manufacturer,d.model,d.serial_number,d.assigned_at,d.archived_at,d.created_at,
        b.id AS acs_binding_id,b.acs_device_id,b.last_inform
      FROM platform.cpe_devices d
      JOIN platform.tenants t ON t.id=d.tenant_id
      LEFT JOIN platform.acs_devices b ON b.cpe_id=d.id AND b.archived_at IS NULL
      ${filters.length ? 'WHERE ' + filters.join(' AND ') : ''}
      ORDER BY d.created_at DESC,d.id`, values)).rows;
    return rows.map(cpeRow);
}

async function servicesForTenant(tenantId) {
    if (!uuid(tenantId)) throw problem('Invalid ISP.');
    const tenant = (await registryQuery('SELECT schema_name FROM platform.tenants WHERE id=$1', [tenantId])).rows[0];
    if (!tenant) throw problem('ISP not found.', 404);
    const schema = tenantSchema(tenant.schema_name);
    return (await registryQuery(`SELECT s.id,s.service_reference,s.billing_account,sub.display_name
      FROM "${schema}".subscriber_services s
      JOIN "${schema}".subscribers sub ON sub.id=s.subscriber_id
      WHERE s.access_type='PPPOE' AND s.archived_at IS NULL
      ORDER BY s.created_at DESC LIMIT 500`)).rows;
}

async function assignCpe(body, actor) {
    const data = body || {};
    const label = typeof data.label === 'string' ? data.label.trim() : '';
    if (!uuid(data.tenant_id) || !uuid(data.service_id) || !label || label.length > 200) {
        throw problem('Choose an ISP, PPPoE service, and a CPE label of up to 200 characters.');
    }
    const reason = requireReason(data.reason);
    const device = await acs.fetchDevice(data.acs_device_id);
    try {
        return await registryTransaction(async db => {
            const tenant = (await db.query('SELECT schema_name FROM platform.tenants WHERE id=$1 FOR SHARE', [data.tenant_id])).rows[0];
            if (!tenant) throw problem('ISP not found.', 404);
            const schema = tenantSchema(tenant.schema_name);
            const service = await db.query(`SELECT id FROM "${schema}".subscriber_services
              WHERE id=$1 AND access_type='PPPOE' AND archived_at IS NULL`, [data.service_id]);
            if (!service.rowCount) throw problem('Choose an active PPPoE service belonging to this ISP.', 409);

            const cpe = (await db.query(`INSERT INTO platform.cpe_devices
                (tenant_id,service_id,label,manufacturer,model,serial_number,assigned_at,assigned_by)
              VALUES($1,$2,$3,$4,$5,$6,NOW(),$7) RETURNING *`,
            [data.tenant_id, data.service_id, label, device.manufacturer, device.model, device.serial_number, actor])).rows[0];
            const binding = (await db.query(`INSERT INTO platform.acs_devices
                (tenant_id,service_id,acs_device_id,label,manufacturer,model,serial_number,last_inform,assigned_by,cpe_id)
              VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
            [data.tenant_id, data.service_id, device.acs_device_id, label, device.manufacturer, device.model, device.serial_number, device.last_inform, actor, cpe.id])).rows[0];
            await db.query(`INSERT INTO platform.audit_log(actor_id,action,resource_id,details)
              VALUES($1,'ASSIGN_CPE',$2,$3)`,
            [actor, cpe.id, JSON.stringify({ tenant_id: data.tenant_id, service_id: data.service_id, acs_device_id: device.acs_device_id, reason })]);
            return {
                ...cpeRow({ ...cpe, acs_binding_id: binding.id, acs_device_id: binding.acs_device_id, last_inform: binding.last_inform }),
            };
        });
    } catch (err) {
        if (err.code === '23505') throw problem('That PPPoE service or ACS device already has an active CPE mapping.', 409);
        throw err;
    }
}

async function removeCpe(cpeId, tenantId, reason, confirm, actor) {
    if (!uuid(cpeId)) throw problem('Invalid CPE.');
    const cleanReason = requireReason(reason);
    return registryTransaction(async db => {
        const cpe = (await db.query(`SELECT d.*,b.id AS acs_binding_id,b.acs_device_id
          FROM platform.cpe_devices d
          LEFT JOIN platform.acs_devices b ON b.cpe_id=d.id AND b.archived_at IS NULL
          WHERE d.id=$1 ${tenantId ? 'AND d.tenant_id=$2' : ''}
          FOR UPDATE OF d`, tenantId ? [cpeId, tenantId] : [cpeId])).rows[0];
        if (!cpe) throw problem('CPE is not available to this ISP.', 404);
        if (cpe.archived_at) throw problem('This CPE is already archived.', 409);

        const accepted = [cpe.label, cpe.serial_number, cpe.acs_device_id]
            .filter(value => typeof value === 'string' && value.trim())
            .map(value => value.trim());
        if (typeof confirm !== 'string' || !accepted.includes(confirm.trim())) {
            throw problem('Type the CPE label, serial number, or ACS device ID exactly to confirm.');
        }

        const history = await db.query(`SELECT 1 FROM platform.acs_actions a
          JOIN platform.acs_devices b ON b.id=a.device_id WHERE b.cpe_id=$1 LIMIT 1`, [cpe.id]);
        if (history.rowCount) {
            await db.query('UPDATE platform.cpe_devices SET archived_at=NOW(),updated_at=NOW() WHERE id=$1', [cpe.id]);
            await db.query('UPDATE platform.acs_devices SET archived_at=NOW(),updated_at=NOW() WHERE cpe_id=$1 AND archived_at IS NULL', [cpe.id]);
            await db.query(`INSERT INTO platform.audit_log(actor_id,action,resource_id,details)
              VALUES($1,'ARCHIVE_CPE',$2,$3)`,
            [actor, cpe.id, JSON.stringify({ tenant_id: cpe.tenant_id, service_id: cpe.service_id, label: cpe.label, acs_device_id: cpe.acs_device_id, reason: cleanReason })]);
            return { deleted: false, archived: true, id: cpe.id };
        }

        await db.query('DELETE FROM platform.acs_devices WHERE cpe_id=$1', [cpe.id]);
        await db.query('DELETE FROM platform.cpe_devices WHERE id=$1', [cpe.id]);
        await db.query(`INSERT INTO platform.audit_log(actor_id,action,resource_id,details)
          VALUES($1,'DELETE_CPE',$2,$3)`,
        [actor, cpe.id, JSON.stringify({ tenant_id: cpe.tenant_id, service_id: cpe.service_id, label: cpe.label, serial_number: cpe.serial_number, acs_device_id: cpe.acs_device_id, reason: cleanReason })]);
        return { deleted: true, archived: false, id: cpe.id };
    });
}

async function requestCpeAction(cpeId, tenantId, action, reason, actor) {
    if (!uuid(cpeId)) throw problem('Invalid CPE.');
    if (!['REFRESH', 'REBOOT'].includes(action)) throw problem('Choose a supported CPE action.');
    const cleanReason = requireReason(reason);
    const cpe = (await registryQuery(`SELECT d.id,d.tenant_id,d.archived_at,b.id AS acs_binding_id,b.acs_device_id
      FROM platform.cpe_devices d
      LEFT JOIN platform.acs_devices b ON b.cpe_id=d.id AND b.archived_at IS NULL
      WHERE d.id=$1 ${tenantId ? 'AND d.tenant_id=$2' : ''}`, tenantId ? [cpeId, tenantId] : [cpeId])).rows[0];
    if (!cpe) throw problem('CPE is not available to this ISP.', 404);
    if (cpe.archived_at) throw problem('This CPE is archived and cannot receive actions.', 409);
    if (!cpe.acs_binding_id) throw problem('This CPE has no active TR-069/ACS binding.', 409);

    const log = await registryTransaction(async db => {
        const result = await db.query(`INSERT INTO platform.acs_actions(device_id,tenant_id,requested_by,action,reason,status)
          VALUES($1,$2,$3,$4,$5,'QUEUED') RETURNING id`, [cpe.acs_binding_id, cpe.tenant_id, actor, action, cleanReason]);
        await db.query(`INSERT INTO platform.audit_log(actor_id,action,resource_id,details)
          VALUES($1,'REQUEST_CPE_ACTION',$2,$3)`,
        [actor, cpe.id, JSON.stringify({ action, acs_device_id: cpe.acs_device_id, reason: cleanReason })]);
        return result.rows[0];
    });
    try {
        const result = await acs.sendAction(cpe.acs_device_id, action);
        await registryQuery(`UPDATE platform.acs_actions SET status=$1,acs_task_id=$2,completed_at=NOW() WHERE id=$3`,
            [result.status === 200 ? 'COMPLETED' : 'QUEUED', result.task_id || null, log.id]);
        return { action_id: log.id, cpe_id: cpe.id, acs_binding_id: cpe.acs_binding_id, queued: result.status === 202 };
    } catch (_err) {
        await registryQuery(`UPDATE platform.acs_actions SET status='FAILED',error_message='GenieACS request failed',completed_at=NOW() WHERE id=$1`, [log.id]);
        throw problem('GenieACS could not queue that CPE action.', 503);
    }
}

module.exports = { listCpe, servicesForTenant, assignCpe, removeCpe, requestCpeAction };
