'use strict';

const axios = require('axios');
const { registryQuery, registryTransaction } = require('../db');
const { encryptSecret, decryptSecret } = require('../utils/crypto');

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
async function sendAction(acsDeviceId, action) {
    if (typeof acsDeviceId !== 'string' || !acsDeviceId.trim() || acsDeviceId.length > 512) throw problem('An ACS device ID is required.');
    if (!['REFRESH', 'REBOOT'].includes(action)) throw problem('Choose a supported CPE action.');
    const connection = await getConnection();
    const task = action === 'REBOOT' ? { name: 'reboot' } : { name: 'refreshObject', objectName: '' };
    const response = await client(connection).post('/devices/' + encodeURIComponent(acsDeviceId.trim()) + '/tasks', task, { params: { connection_request: '' } });
    return { status: response.status, task_id: String(response.data?._id || '').slice(0, 200) || null };
}

module.exports = { safeConnection, getConnection, saveConnection, testConnection, fetchDevice, sendAction };
