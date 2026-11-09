'use strict';

const axios = require('axios');
const { registryQuery, registryTransaction } = require('../db');
const { encryptSecret, decryptSecret } = require('../utils/crypto');
const problem = (message, status = 400) => Object.assign(new Error(message), { status });
function validBaseUrl(value) {
    let url; try { url = new URL(value); } catch (_err) { throw problem('WhatsApp Graph API base URL must be a valid HTTPS URL.'); }
    if (url.protocol !== 'https:' || url.hostname !== 'graph.facebook.com' || !/^\/v\d+\.\d+$/.test(url.pathname) || url.username || url.password || url.search || url.hash) throw problem('Use an HTTPS Graph API base URL such as https://graph.facebook.com/vNN.N.');
    return url.toString().replace(/\/$/, '');
}
function safeGateway(row) { return { configured:Boolean(row),is_active:Boolean(row?.is_active),configuration:{api_base_url:row?.api_base_url||'',phone_number_id:row?.phone_number_id||'',template_name:row?.template_name||'',template_language:row?.template_language||''},access_token_configured:Boolean(row?.encrypted_access_token) }; }
function validate(body) {
    const data=body?.credentials;
    if(typeof body?.is_active!=='boolean'||!data||typeof data!=='object'||Array.isArray(data)||Object.keys(data).some(key=>!['api_base_url','phone_number_id','access_token','template_name','template_language'].includes(key)))throw problem('Complete the WhatsApp Cloud API settings and active status.');
    const baseUrl=validBaseUrl(data.api_base_url);
    if(!/^\d{5,64}$/.test(String(data.phone_number_id||''))||typeof data.access_token!=='string'||!data.access_token.trim()||data.access_token.length>4096||typeof data.template_name!=='string'||!/^[a-z0-9_]{1,512}$/.test(data.template_name)||typeof data.template_language!=='string'||!/^[a-z]{2,3}([_-][A-Za-z]{2,4})?$/.test(data.template_language))throw problem('Use a numeric phone-number ID, access token, approved lowercase template name, and language code such as en or en_US.');
    return {baseUrl,phoneNumberId:String(data.phone_number_id),accessToken:data.access_token.trim(),templateName:data.template_name,templateLanguage:data.template_language};
}
async function listGateway(){return safeGateway((await registryQuery('SELECT * FROM platform.whatsapp_cloud_gateway WHERE singleton=TRUE')).rows[0]);}
async function saveGateway(body,actor){
    const data=validate(body);return registryTransaction(async client=>{
        const row=(await client.query(`INSERT INTO platform.whatsapp_cloud_gateway(singleton,api_base_url,phone_number_id,encrypted_access_token,template_name,template_language,is_active)
          VALUES(TRUE,$1,$2,$3,$4,$5,$6) ON CONFLICT(singleton) DO UPDATE SET api_base_url=EXCLUDED.api_base_url,phone_number_id=EXCLUDED.phone_number_id,encrypted_access_token=EXCLUDED.encrypted_access_token,template_name=EXCLUDED.template_name,template_language=EXCLUDED.template_language,is_active=EXCLUDED.is_active,updated_at=NOW() RETURNING *`,[data.baseUrl,data.phoneNumberId,encryptSecret(data.accessToken),data.templateName,data.templateLanguage,body.is_active])).rows[0];
        await client.query(`INSERT INTO platform.audit_log(actor_id,action,details) VALUES($1,'SAVE_WHATSAPP_CLOUD_GATEWAY',$2)`,[actor,JSON.stringify({is_active:body.is_active,template_name:data.templateName})]);return safeGateway(row);
    });
}
async function settings(){const row=(await registryQuery('SELECT * FROM platform.whatsapp_cloud_gateway WHERE singleton=TRUE AND is_active=TRUE')).rows[0];if(!row)return null;return{baseUrl:row.api_base_url,phoneNumberId:row.phone_number_id,accessToken:decryptSecret(row.encrypted_access_token),templateName:row.template_name,templateLanguage:row.template_language};}
async function claim(){return registryTransaction(async client=>{const result=await client.query(`SELECT o.id,o.recipient,t.name AS tenant_name,i.invoice_number,i.due_at::date::text AS due_on,n.stage
  FROM platform.notification_outbox o JOIN platform.tenants t ON t.id=o.tenant_id JOIN platform.subscription_invoices i ON i.id=o.invoice_id JOIN platform.dunning_notices n ON n.id=o.notice_id
  WHERE o.channel='WHATSAPP' AND o.status='QUEUED' ORDER BY o.created_at LIMIT 1 FOR UPDATE SKIP LOCKED`);if(!result.rowCount)return null;await client.query("UPDATE platform.notification_outbox SET status='PROCESSING' WHERE id=$1",[result.rows[0].id]);return result.rows[0];});}
async function dispatchOne(){
    const config=await settings();if(!config)return{sent:0,reason:'DISABLED'};const item=await claim();if(!item)return{sent:0,reason:'EMPTY'};
    try{const response=await axios.post(config.baseUrl+'/'+encodeURIComponent(config.phoneNumberId)+'/messages',{messaging_product:'whatsapp',to:item.recipient,type:'template',template:{name:config.templateName,language:{code:config.templateLanguage},components:[{type:'body',parameters:[{type:'text',text:item.tenant_name},{type:'text',text:'PL-'+item.invoice_number},{type:'text',text:item.due_on},{type:'text',text:item.stage.replace('_',' ').toLowerCase()}]}]}},{headers:{Authorization:'Bearer '+config.accessToken,'Content-Type':'application/json'},timeout:15000,validateStatus:status=>status>=200&&status<300});const messageId=response.data?.messages?.[0]?.id;if(!messageId)throw new Error('WhatsApp did not return a message ID.');await registryQuery("UPDATE platform.notification_outbox SET status='SENT',provider_reference=$1,delivered_at=NOW() WHERE id=$2",[String(messageId).slice(0,200),item.id]);return{sent:1};}
    catch(_err){await registryQuery("UPDATE platform.notification_outbox SET status='FAILED',error_message='WhatsApp Cloud API rejected or could not accept the template message' WHERE id=$1",[item.id]);return{sent:0,reason:'FAILED'};}
}
module.exports={listGateway,saveGateway,dispatchOne};
