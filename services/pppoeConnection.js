 'use strict';
const net=require('net');
const axios=require('axios');
const {decryptSecret}=require('../utils/crypto');
const {query,registryQuery,registryTransaction}=require('../db');
const {currentTenant,enabled,runWithTenant}=require('../utils/tenantContext');
function sourceIp(req){return String(req.socket?.remoteAddress||'').replace(/^::ffff:/,'');}
function validNetwork(value){
 if(typeof value!=='string'||!/^\d+\.\d+\.\d+\.\d+\/\d{1,2}$/.test(value))return false;
 const [ip,bits]=value.split('/'),prefix=Number(bits);if(!net.isIPv4(ip)||prefix<1||prefix>32)return false;
 const bytes=ip.split('.').map(Number),n=bytes.reduce((a,b)=>((a<<8)>>>0)+b,0)>>>0,mask=(0xffffffff<<(32-prefix))>>>0;
 if(((n&mask)>>>0)!==n)return false;
 return (bytes[0]===10&&prefix>=8)||(bytes[0]===172&&bytes[1]>=16&&bytes[1]<=31&&prefix>=12)||(bytes[0]===192&&bytes[1]===168&&prefix>=16);
}
async function saveNetwork(tenantId,body,actor){
 if(!/^[a-f0-9-]{36}$/i.test(tenantId)||!validNetwork(body?.network)||body.routed_source_confirmed!==true||typeof body.reason!=='string'||body.reason.trim().length<10||body.reason.length>1000)throw Object.assign(new Error('Provide a private network base/CIDR, routed-source confirmation and reason.'),{status:400});
 return registryTransaction(async client=>{
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('portal-networks',0))");
  const t=await client.query('SELECT id FROM platform.tenants WHERE id=$1 FOR SHARE',[tenantId]);if(!t.rowCount)throw Object.assign(new Error('ISP not found.'),{status:404});
  const overlap=await client.query('SELECT tenant_id FROM platform.portal_networks WHERE network && $1::cidr AND tenant_id<>$2',[body.network,tenantId]);
  if(overlap.rowCount)throw Object.assign(new Error('This range overlaps another ISP. Assign a unique routed range to each ISP.'),{status:409});
  await client.query('INSERT INTO platform.portal_networks(tenant_id,network) VALUES($1,$2::cidr) ON CONFLICT(tenant_id) DO UPDATE SET network=EXCLUDED.network,updated_at=NOW()',[tenantId,body.network]);
  await client.query("INSERT INTO platform.audit_log(actor_id,action,resource_id,details) VALUES($1,'SET_PORTAL_NETWORK',$2,$3)",[actor,tenantId,JSON.stringify({network:body.network,reason:body.reason.trim(),routed_source_confirmed:true})]);return {configured:true};
 });
}
async function resolveNetworkTenant(req,res,next){
 if(!enabled())return next();
 const ip=sourceIp(req);if(!net.isIPv4(ip))return res.status(409).json({error:'Connect through the ISP renewal network to identify your package.'});
 try{
  const matched=await registryQuery(`SELECT t.id,t.slug,t.name,t.schema_name,t.legacy_config,t.radius_token_hash FROM platform.portal_networks n JOIN platform.tenants t ON t.id=n.tenant_id WHERE $1::inet <<= n.network AND t.status='ACTIVE'`,[ip]);
  if(matched.rowCount!==1)return res.status(409).json({error:'This connection is not on a configured ISP renewal network.'});
  const tenant=matched.rows[0],hint=req.get('X-ISP-Slug')||req.query.isp;
  if(hint&&hint!==tenant.slug)return res.status(409).json({error:'This connection belongs to a different ISP. Open the renewal link supplied by your ISP.'});
  req.tenant=tenant;req.connectionTenant=true;return runWithTenant(tenant,next);
 }catch(_err){return res.status(503).json({error:'Connection identification is temporarily unavailable.'});}
}
async function identify(req,binding){
 const ip=sourceIp(req);if(!enabled()||!net.isIPv4(ip))return null;
 // Intentionally use the TCP peer, never browser input, X-Forwarded-For or req.ip.
 const network=await registryQuery('SELECT tenant_id FROM platform.portal_networks WHERE $1::inet <<= network',[ip]);
 if(network.rowCount!==1||network.rows[0].tenant_id!==currentTenant()?.id)return null;
 const rows=await query(`SELECT r.id,r.service_id,r.nas_id,c.username,n.host,n.port,n.api_username,n.encrypted_password AS nas_password FROM radius_sessions r
  JOIN subscriber_services s ON s.id=r.service_id JOIN service_network_configs c ON c.service_id=s.id AND c.nas_id=r.nas_id
  JOIN network_access_servers n ON n.id=r.nas_id
  WHERE r.framed_ip=$1::inet AND r.stopped_at IS NULL AND r.last_event_at>=NOW()-interval '10 minutes'
   AND n.radius_enabled=TRUE AND n.radius_accounting_state<>'OFF' AND c.auth_mode='RADIUS' AND s.access_type='PPPOE'
  ORDER BY r.last_event_at DESC LIMIT 2`,[ip]);
 if(rows.rowCount!==1)return null;const r=rows.rows[0];
 if(binding&&(binding.ip!==ip||binding.session_id!==r.id||binding.sub!==r.service_id))return null;
 // Confirm on the NAS as well: a lost Stop packet or IP reuse must not
 // send a new household's payment to an old accounting session.
 try{
  const active=await axios.get('https://'+r.host+':'+r.port+'/rest/ppp/active',{auth:{username:r.api_username,password:decryptSecret(r.nas_password)},params:{address:ip,'.proplist':'name,address,service'},timeout:8000,maxRedirects:0});
  if(!Array.isArray(active.data))return null;
  const sameIp=active.data.filter(s=>s.address===ip&&s.service==='pppoe');
  if(sameIp.length!==1||sameIp[0].name!==r.username)return null;
 }catch(_err){return null;}
 return {service_id:r.service_id,session_id:r.id,ip};
}
async function packageSummary(id){
 const service=(await query(`SELECT p.plan_name FROM subscriber_services s JOIN pricing_plans p ON p.id=s.plan_id WHERE s.id=$1 AND s.access_type='PPPOE'`,[id])).rows[0];if(!service)return null;
 const invoice=(await query(`SELECT id,total_minor::text,outstanding_minor::text,payment_status FROM billing_invoice_balances WHERE service_id=$1
  AND period_start<=(NOW() AT TIME ZONE 'Africa/Nairobi')::date AND period_end>(NOW() AT TIME ZONE 'Africa/Nairobi')::date ORDER BY period_start DESC LIMIT 1`,[id])).rows[0]||null;
 const configured=(await query("SELECT provider_name FROM gateways_config WHERE is_active=TRUE AND provider_name IN ('MPESA_DARAJA','AIRTEL_MONEY')")).rows.map(r=>r.provider_name);
 return {plan_name:service.plan_name,amount_minor:invoice?.outstanding_minor||'0',package_total_minor:invoice?.total_minor||null,payment_status:invoice?.payment_status||'NO_INVOICE',providers:configured};
}
module.exports={sourceIp,validNetwork,saveNetwork,resolveNetworkTenant,identify,packageSummary};
