'use strict';

const axios = require('axios');
const { registryQuery, registryTransaction } = require('../db');
const { encryptSecret, decryptSecret } = require('../utils/crypto');

const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const problem = (message, status = 400) => Object.assign(new Error(message), { status });
function safeBaseUrl(value) {
    let url; try { url = new URL(value); } catch (_err) { throw problem('ACS NBI URL must be a valid HTTPS URL.'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw problem('ACS NBI URL requires HTTPS without embedded credentials, query, or fragment.');
    return url.toString().replace(/\/$/, '');
}
function safeConnection(row) { return { configured: Boolean(row), is_active: Boolean(row?.is_active), base_url: row?.base_url || '', username: row?.username || '', password_configured: Boolean(row?.encrypted_password) }; }
async function getConnection(required = true) {
    const row = (await registryQuery('SELECT * FROM platform.acs_connection WHERE singleton=TRUE')).rows[0];
    if (!row && !required) return null;
    if (!row || !row.is_active) throw problem('The platform GenieACS connection is not configured.', 409);
    return { ...row, password: decryptSecret(row.encrypted_password) };
}
function client(connection) {
    return axios.create({ baseURL: connection.base_url, auth: { username: connection.username, password: connection.password }, timeout: 12000, maxRedirects: 0, validateStatus: status => status >= 200 && status < 300 });
}
async function saveConnection(body, actor) {
    const data = body || {};
    if (typeof data.username !== 'string' || !data.username.trim() || data.username.length > 200 || typeof data.password !== 'string' || !data.password || data.password.length > 2048 || typeof data.is_active !== 'boolean') throw problem('ACS NBI URL, username, password and active status are required.');
    const baseUrl = safeBaseUrl(data.base_url);
    return registryTransaction(async db => {
        const result = await db.query(`INSERT INTO platform.acs_connection(singleton,base_url,username,encrypted_password,is_active) VALUES(TRUE,$1,$2,$3,$4)
          ON CONFLICT(singleton) DO UPDATE SET base_url=EXCLUDED.base_url,username=EXCLUDED.username,encrypted_password=EXCLUDED.encrypted_password,is_active=EXCLUDED.is_active,updated_at=NOW()
          RETURNING *`, [baseUrl, data.username.trim(), encryptSecret(data.password), data.is_active]);
        await db.query(`INSERT INTO platform.audit_log(actor_id,action,details) VALUES($1,'SAVE_GENIEACS_CONNECTION',$2)`, [actor, JSON.stringify({ base_url: baseUrl, is_active: data.is_active })]);
        return safeConnection(result.rows[0]);
    });
}
async function testConnection() {
    const connection = await getConnection();
    try { await client(connection).get('/devices/', { params: { query: JSON.stringify({}), projection: '_id', limit: 1 } }); return { reachable: true }; }
    catch (_err) { return { reachable: false, error: 'Could not reach or authenticate to GenieACS NBI.' }; }
}
function value(device, names) {
    for (const name of names) {
        const cell = device?.[name]; const raw = Array.isArray(cell) ? cell[0] : cell;
        if (raw && typeof raw === 'object' && raw._value !== undefined) return String(raw._value);
        if (raw !== undefined && raw !== null && typeof raw !== 'object') return String(raw);
    }
    return null;
}
async function fetchDevice(acsDeviceId) {
    if (typeof acsDeviceId !== 'string' || !acsDeviceId.trim() || acsDeviceId.length > 512) throw problem('A GenieACS device ID is required.');
    const connection = await getConnection();
    try {
        const response = await client(connection).get('/devices/', { params: { query: JSON.stringify({ _id: acsDeviceId.trim() }), projection: '_id,_lastInform,DeviceID.Manufacturer,DeviceID.ProductClass,DeviceID.SerialNumber,InternetGatewayDevice.DeviceInfo.Manufacturer,InternetGatewayDevice.DeviceInfo.ModelName,InternetGatewayDevice.DeviceInfo.SerialNumber' } });
        const device = Array.isArray(response.data) ? response.data[0] : null;
        if (!device) throw problem('GenieACS did not find that device.', 404);
        return { acs_device_id: acsDeviceId.trim(), manufacturer: value(device, ['DeviceID.Manufacturer', 'InternetGatewayDevice.DeviceInfo.Manufacturer']), model: value(device, ['DeviceID.ProductClass', 'InternetGatewayDevice.DeviceInfo.ModelName']), serial_number: value(device, ['DeviceID.SerialNumber', 'InternetGatewayDevice.DeviceInfo.SerialNumber']), last_inform: device._lastInform || null };
    } catch (err) { if (err.status) throw err; throw problem('Could not read this device from GenieACS.', 503); }
}
async function listDevices(tenantId = null, includeArchived = false) {
    const filters = [];
    const values = [];
    if (tenantId) { values.push(tenantId); filters.push(`d.tenant_id=$${values.length}`); }
    if (!includeArchived) filters.push('d.archived_at IS NULL');
    const rows = (await registryQuery(`SELECT d.id,d.tenant_id,t.name AS tenant_name,d.service_id,d.acs_device_id,d.label,d.manufacturer,d.model,d.serial_number,d.last_inform,d.assigned_at,d.archived_at
      FROM platform.acs_devices d JOIN platform.tenants t ON t.id=d.tenant_id ${filters.length ? 'WHERE ' + filters.join(' AND ') : ''} ORDER BY d.assigned_at DESC`, values)).rows;
    return rows;
}
async function assignDevice(body, actor) {
    if (!uuid(body?.tenant_id) || !uuid(body?.service_id) || typeof body?.label !== 'string' || !body.label.trim() || body.label.length > 200 || typeof body?.reason !== 'string' || body.reason.trim().length < 10 || body.reason.length > 1000) throw problem('Choose an ISP, PPPoE service, CPE label, and a reason of at least 10 characters.');
    const device = await fetchDevice(body.acs_device_id);
    return registryTransaction(async db => {
        const tenant = (await db.query('SELECT schema_name FROM platform.tenants WHERE id=$1 FOR SHARE', [body.tenant_id])).rows[0];
        if (!tenant) throw problem('ISP not found.', 404);
        const schema = tenant.schema_name; if (!/^isp_[a-f0-9]{32}$/.test(schema) && schema !== 'public') throw new Error('Invalid ISP schema.');
        const service = await db.query(`SELECT id FROM "${schema}".subscriber_services WHERE id=$1 AND access_type='PPPOE'`, [body.service_id]);
        if (!service.rowCount) throw problem('Choose a PPPoE service belonging to this ISP.', 409);
        const result = await db.query(`INSERT INTO platform.acs_devices(tenant_id,service_id,acs_device_id,label,manufacturer,model,serial_number,last_inform,assigned_by)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`, [body.tenant_id, body.service_id, device.acs_device_id, body.label.trim(), device.manufacturer, device.model, device.serial_number, device.last_inform, actor]);
        await db.query(`INSERT INTO platform.audit_log(actor_id,action,resource_id,details) VALUES($1,'ASSIGN_ACS_DEVICE',$2,$3)`, [actor, result.rows[0].id, JSON.stringify({ tenant_id: body.tenant_id, service_id: body.service_id, reason: body.reason.trim() })]);
        return result.rows[0];
    });
}
async function servicesForTenant(tenantId) {
    if (!uuid(tenantId)) throw problem('Invalid ISP.');
    const tenant = (await registryQuery('SELECT schema_name FROM platform.tenants WHERE id=$1', [tenantId])).rows[0];
    if (!tenant) throw problem('ISP not found.', 404);
    const schema = tenant.schema_name; if (!/^isp_[a-f0-9]{32}$/.test(schema) && schema !== 'public') throw new Error('Invalid ISP schema.');
    return (await registryQuery(`SELECT s.id,s.service_reference,s.billing_account,sub.display_name FROM "${schema}".subscriber_services s JOIN "${schema}".subscribers sub ON sub.id=s.subscriber_id WHERE s.access_type='PPPOE' ORDER BY s.created_at DESC LIMIT 500`)).rows;
}
async function requestAction(deviceId, tenantId, action, reason, actor) {
    if (!uuid(deviceId) || !['REFRESH', 'REBOOT'].includes(action) || typeof reason !== 'string' || reason.trim().length < 10 || reason.length > 1000) throw problem('Choose a supported CPE action and give a reason of at least 10 characters.');
    const device = (await registryQuery(`SELECT * FROM platform.acs_devices WHERE id=$1 AND archived_at IS NULL ${tenantId ? 'AND tenant_id=$2' : ''}`, tenantId ? [deviceId, tenantId] : [deviceId])).rows[0];
    if (!device) throw problem('CPE is not available to this ISP.', 404);
    const log = await registryTransaction(async db => {
        const result = await db.query(`INSERT INTO platform.acs_actions(device_id,tenant_id,requested_by,action,reason,status) VALUES($1,$2,$3,$4,$5,'QUEUED') RETURNING id`, [device.id, device.tenant_id, actor, action, reason.trim()]);
        await db.query(`INSERT INTO platform.audit_log(actor_id,action,resource_id,details) VALUES($1,'REQUEST_ACS_'+$2,$3,$4)`, [actor, action, device.id, JSON.stringify({ reason: reason.trim() })]);
        return result.rows[0];
    });
    try {
        const connection = await getConnection(); const task = action === 'REBOOT' ? { name: 'reboot' } : { name: 'refreshObject', objectName: '' };
        const response = await client(connection).post('/devices/' + encodeURIComponent(device.acs_device_id) + '/tasks', task, { params: { connection_request: '' } });
        await registryQuery(`UPDATE platform.acs_actions SET status=$1,acs_task_id=$2,completed_at=NOW() WHERE id=$3`, [response.status === 200 ? 'COMPLETED' : 'QUEUED', String(response.data?._id || '').slice(0, 200) || null, log.id]);
        return { action_id: log.id, queued: response.status === 202 };
    } catch (_err) {
        await registryQuery(`UPDATE platform.acs_actions SET status='FAILED',error_message='GenieACS request failed',completed_at=NOW() WHERE id=$1`, [log.id]);
        throw problem('GenieACS could not queue that device action.', 503);
    }
}

async function unassignDevice(deviceId, tenantId, reason, confirm, actor) {
    if (!uuid(deviceId) || typeof reason !== 'string' || reason.trim().length < 10 || reason.length > 1000) throw problem('Choose a CPE and give a reason of at least 10 characters.');
    return registryTransaction(async db => {
        const device = (await db.query(`SELECT * FROM platform.acs_devices WHERE id=$1 ${tenantId ? 'AND tenant_id=$2' : ''} FOR UPDATE`, tenantId ? [deviceId, tenantId] : [deviceId])).rows[0];
        if (!device) throw problem('CPE is not available to this ISP.', 404);
        if (device.archived_at) throw problem('This CPE mapping is already archived.', 409);
        if (typeof confirm !== 'string' || !confirm.trim() || (confirm.trim() !== device.label.trim() && confirm.trim() !== device.acs_device_id.trim())) {
            throw problem('Type the CPE label or ACS device ID exactly to confirm.', 400);
        }
        const history = await db.query('SELECT 1 FROM platform.acs_actions WHERE device_id=$1 LIMIT 1', [device.id]);
        if (history.rowCount) {
            await db.query('UPDATE platform.acs_devices SET archived_at=NOW() WHERE id=$1', [device.id]);
            await db.query(`INSERT INTO platform.audit_log(actor_id,action,resource_id,details) VALUES($1,'ARCHIVE_ACS_DEVICE',$2,$3)`, [actor, device.id, JSON.stringify({ tenant_id: device.tenant_id, service_id: device.service_id, reason: reason.trim() })]);
            return { deleted: false, archived: true, id: device.id };
        }
        await db.query('DELETE FROM platform.acs_devices WHERE id=$1', [device.id]);
        await db.query(`INSERT INTO platform.audit_log(actor_id,action,resource_id,details) VALUES($1,'DELETE_ACS_DEVICE',$2,$3)`, [actor, device.id, JSON.stringify({ tenant_id: device.tenant_id, service_id: device.service_id, label: device.label, reason: reason.trim() })]);
        return { deleted: true, archived: false, id: device.id };
    });
}

module.exports = { safeConnection, getConnection, saveConnection, testConnection, listDevices, assignDevice, unassignDevice, servicesForTenant, requestAction };
