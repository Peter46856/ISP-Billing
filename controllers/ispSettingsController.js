'use strict';
const axios=require('axios');
const {query,withTransaction}=require('../db');
const {encryptSecret,decryptSecret}=require('../utils/crypto');
const {requireReason,requireConfirmation,audit:lifecycleAudit}=require('../utils/recordManagement');
const {currentTenant}=require('../utils/tenantContext');
const logger=require('../utils/logger');
const secretKeys=['consumer_secret','passkey','webhook_secret','router_pass','api_key'];
const fields={MPESA_DARAJA:['consumer_key','consumer_secret','shortcode','passkey','callback_url','environment'],AIRTEL_MONEY:['api_key','base_url','webhook_secret'],MIKROTIK_ROUTER:['router_host','router_port','router_user','router_pass','use_ssl','nas_id'],AFRICAS_TALKING_SMS:['username','api_key','sender_id','environment']};
const validId=id=>typeof id==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id);
const text=(v,max=512)=>typeof v==='string'&&v.trim().length>0&&v.length<=max;
const reason=v=>text(v,1000)&&v.trim().length>=10;
const host=v=>text(v,253)&&/^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(v);
const problem=(message,status=400)=>Object.assign(new Error(message),{status});
function fail(res,err){logger.error({code:err.code||'ISP_SETTINGS'},'ISP settings operation failed');return res.status(err.status||(err.code==='23505'?409:500)).json({error:err.status?err.message:err.code==='23505'?'Configuration conflict. Refresh and try again.':'Settings operation failed.'});}
async function audit(client,req,action,id,details){await client.query(`INSERT INTO admin_audit_log (admin_username,action,resource_type,resource_id,details_json,ip_address) VALUES ($1,$2,'isp_settings',$3,$4,$5)`,[req.admin.sub,action,id,JSON.stringify(details),req.ip]);}
function safeGateway(row){
    const configuration={},configured_secrets={};
    for(const [key,value] of Object.entries(row.credentials_json||{})){
        if(secretKeys.includes(key))configured_secrets[key]=Boolean(value);
        else if((fields[row.provider_name]||[]).includes(key))configuration[key]=value;
    }
    return {id:row.id,provider_name:row.provider_name,is_active:row.is_active,updated_at:row.updated_at,configuration,configured_secrets};
}
function httpsUrl(value,label){let url;try{url=new URL(value);}catch(_err){throw problem(label+' must be a valid HTTPS URL.');}if(url.protocol!=='https:'||url.username||url.password||url.hash)throw problem(label+' requires HTTPS without embedded credentials or fragments.');return url;}
function validate(provider,data){
    if(provider==='MPESA_DARAJA'){
        for(const k of ['consumer_key','consumer_secret','shortcode','passkey','callback_url'])if(!text(data[k],2048))throw problem('Complete all required M-Pesa credentials.');
        if(!/^\d{1,20}$/.test(data.shortcode)||!['sandbox','production'].includes(data.environment))throw problem('Provide a numeric shortcode and sandbox or production environment.');
        const url=httpsUrl(data.callback_url,'M-Pesa callback'),tenant=currentTenant();
        if(tenant ? url.pathname!=='/webhooks/'+tenant.slug+'/mpesa' && !(tenant.legacy_config && url.pathname==='/webhooks/mpesa') : url.pathname!=='/webhooks/mpesa')throw problem('Use the M-Pesa callback route for this ISP.');
    }else if(provider==='AIRTEL_MONEY'){
        if(!text(data.api_key,2048)||!text(data.webhook_secret,2048))throw problem('API key and webhook signing secret are required.');
        httpsUrl(data.base_url,'Aggregator API base URL');
    }else if(provider==='MIKROTIK_ROUTER'&&!data.nas_id){
        if(!host(data.router_host)||!text(data.router_user)||!text(data.router_pass,2048)||!Number.isInteger(data.router_port)||data.router_port<1||data.router_port>65535||data.use_ssl!==true)throw problem('Valid router host, HTTPS port, user and password required.');
    }else if(provider==='AFRICAS_TALKING_SMS'){
        const sender=typeof data.sender_id==='string'?data.sender_id:'';
        if(!text(data.username,100)||!text(data.api_key,2048)||sender.length>30||!['sandbox','production'].includes(data.environment))throw problem('Provide the Africa\'s Talking username, API key, optional sender ID, and sandbox or production environment.');
    }
}
async function listGateways(_req,res){try{return res.json({gateways:(await query('SELECT id,provider_name,is_active,updated_at,credentials_json FROM gateways_config ORDER BY provider_name')).rows.map(safeGateway)});}catch(err){return fail(res,err);}}
async function saveGateway(req,res){
    const provider=req.params.providerName,body=req.body||{};
    if(!fields[provider]||typeof body.is_active!=='boolean'||!reason(body.reason)||!body.credentials||typeof body.credentials!=='object'||Array.isArray(body.credentials)||Object.keys(body.credentials).some(k=>!fields[provider].includes(k)))return res.status(400).json({error:'Supported provider, credentials, active status and reason (10-1000 characters) required.'});
    try{
        const row=await withTransaction(async client=>{
            await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['gateway:'+(currentTenant()?.id||'legacy')+':'+provider]);
            const existing=(await client.query('SELECT credentials_json FROM gateways_config WHERE provider_name=$1 FOR UPDATE',[provider])).rows[0];
            const merged={...(existing?.credentials_json||{})};
            for(const [key,value] of Object.entries(body.credentials)){
                if(secretKeys.includes(key)){
                    if(value===undefined||value===null||value==='')continue;
                    if(!text(value,2048)||/^[*•]+$/.test(value))throw problem('Provide a real credential value, or leave it blank to retain the saved secret.');
                    merged[key]=encryptSecret(value);
                }else merged[key]=typeof value==='string'?value.trim():value;
            }
            if(!existing&&!body.is_active)throw problem('Configure the gateway before disabling it.',409);
            if(body.is_active){
                const check={...merged};for(const key of secretKeys)if(check[key])check[key]=decryptSecret(check[key]);
                validate(provider,check);
                if(provider==='MIKROTIK_ROUTER'&&check.nas_id){if(!validId(check.nas_id)||(await client.query('SELECT id FROM network_access_servers WHERE id=$1',[check.nas_id])).rowCount!==1)throw problem('Router not found.',404);}
            }
            const result=await client.query(`INSERT INTO gateways_config (provider_name,credentials_json,is_active) VALUES ($1,$2,$3)
                ON CONFLICT(provider_name) DO UPDATE SET credentials_json=EXCLUDED.credentials_json,is_active=EXCLUDED.is_active,updated_at=NOW()
                RETURNING id,provider_name,is_active,updated_at,credentials_json`,[provider,JSON.stringify(merged),body.is_active]);
            await audit(client,req,'SAVE_GATEWAY_SETTINGS',result.rows[0].id,{provider,is_active:body.is_active,reason:body.reason.trim()});return result.rows[0];
        });return res.json({gateway:safeGateway(row)});
    }catch(err){return fail(res,err);}
}
async function deleteGateway(req,res){
    const provider=req.params.providerName;
    if(!fields[provider])return res.status(400).json({error:'Unsupported provider.'});
    try{
        const reason=requireReason(req.body?.reason);requireConfirmation(req.body?.confirm,provider);
        const deleted=await withTransaction(async client=>{
            const existing=(await client.query('SELECT id FROM gateways_config WHERE provider_name=$1 FOR UPDATE',[provider])).rows[0];
            if(!existing)throw problem('This gateway is not configured.',404);
            await client.query('DELETE FROM gateways_config WHERE id=$1',[existing.id]);
            await lifecycleAudit(client,req,'DELETE_GATEWAY_SETTINGS','gateways_config',existing.id,{provider,reason});
            return {deleted:true,provider};
        });
        return res.json(deleted);
    }catch(err){return fail(res,err);}
}
async function updateRouter(req,res){    const {name,host:address,port,api_username,password='',reason:why}=req.body||{};
    if(!validId(req.params.id)||!text(name,100)||!host(address)||!Number.isInteger(port)||port<1||port>65535||!text(api_username,100)||typeof password!=='string'||password.length>512||!reason(why))return res.status(400).json({error:'Valid router settings and reason required. Leave password blank to keep it.'});
    try{const router=await withTransaction(async client=>{
        const current=(await client.query('SELECT * FROM network_access_servers WHERE id=$1 FOR UPDATE',[req.params.id])).rows[0];if(!current)throw problem('Router not found.',404);
        const linked=await client.query('SELECT service_id FROM service_network_configs WHERE nas_id=$1 LIMIT 1',[req.params.id]);
        if(linked.rowCount&&(current.host!==address||current.port!==port||current.api_username!==api_username))throw problem('This router has linked services. Keep its host, port and API username unchanged; add a new router for a network migration.',409);
        const result=await client.query('UPDATE network_access_servers SET name=$1,host=$2,port=$3,api_username=$4,encrypted_password=$5 WHERE id=$6 RETURNING id,name,host,port,api_username',[name.trim(),address,port,api_username,password?encryptSecret(password):current.encrypted_password,req.params.id]);
        await audit(client,req,'UPDATE_ROUTER_SETTINGS',req.params.id,{reason:why.trim(),password_changed:Boolean(password)});return result.rows[0];
    });return res.json({router});}catch(err){return fail(res,err);}
}
async function useHotspotRouter(req,res){
    if(!validId(req.params.id)||!reason(req.body?.reason))return res.status(400).json({error:'Valid router and reason required.'});
    try{await withTransaction(async client=>{
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['gateway:'+(currentTenant()?.id||'legacy')+':MIKROTIK_ROUTER']);
        const nas=await client.query('SELECT id FROM network_access_servers WHERE id=$1 FOR SHARE',[req.params.id]);if(!nas.rowCount)throw problem('Router not found.',404);
        await client.query(`INSERT INTO gateways_config (provider_name,credentials_json,is_active) VALUES ('MIKROTIK_ROUTER',$1,TRUE)
            ON CONFLICT(provider_name) DO UPDATE SET credentials_json=EXCLUDED.credentials_json,is_active=TRUE,updated_at=NOW()`,[JSON.stringify({nas_id:req.params.id,use_ssl:true})]);
        await audit(client,req,'SET_DEFAULT_HOTSPOT_ROUTER',req.params.id,{reason:req.body.reason.trim()});
    });return res.json({configured:true});}catch(err){return fail(res,err);}
}
async function testRouter(req,res){
    if(!validId(req.params.id))return res.status(400).json({error:'Invalid router ID.'});
    try{const result=await withTransaction(async client=>{
        const row=(await client.query('SELECT host,port,api_username,encrypted_password FROM network_access_servers WHERE id=$1 FOR SHARE',[req.params.id])).rows[0];if(!row)throw problem('Router not found.',404);
        let outcome;
        try{const response=await axios.get('https://'+row.host+':'+row.port+'/rest/system/identity',{auth:{username:row.api_username,password:decryptSecret(row.encrypted_password)},timeout:8000,maxRedirects:0});
            if(!response.data||typeof response.data.name!=='string')throw new Error('Invalid response');outcome={reachable:true,identity:response.data.name.slice(0,100)};
        }catch(_err){outcome={reachable:false,error:'Router connection failed. Check its HTTPS certificate, API credentials and network reachability.'};}
        await audit(client,req,'TEST_ROUTER_CONNECTION',req.params.id,{reachable:outcome.reachable});return outcome;
    });return res.json(result);}catch(err){return fail(res,err);}
}
async function testMpesa(req,res){
    if(req.params.providerName!=='MPESA_DARAJA')return res.status(400).json({error:'This connection test supports M-Pesa Daraja only.'});
    let reachable=false;try{await require('../services/mpesaService').getAccessToken();reachable=true;}catch(_err){/* Sanitized result below. */}
    try{await withTransaction(client=>audit(client,req,'TEST_MPESA_CREDENTIALS','MPESA_DARAJA',{reachable}));return res.json({reachable,...(!reachable?{error:'M-Pesa OAuth check failed. Verify this ISP consumer key, secret and environment.'}:{})});}catch(err){return fail(res,err);}
}
async function setupStatus(_req,res){try{const [routers,plans,gateways]=await Promise.all([query('SELECT COUNT(*)::int AS count FROM network_access_servers'),query('SELECT COUNT(*)::int AS count FROM pricing_plans WHERE is_active=TRUE'),query('SELECT provider_name FROM gateways_config WHERE is_active=TRUE')]);return res.json({routers:routers.rows[0].count,active_plans:plans.rows[0].count,active_gateways:gateways.rows.map(g=>g.provider_name),embedded_workers:process.env.RUN_WORKERS_EMBEDDED!=='false'});}catch(err){return fail(res,err);}}
module.exports={listGateways,saveGateway,deleteGateway,updateRouter,useHotspotRouter,testRouter,testMpesa,setupStatus};
