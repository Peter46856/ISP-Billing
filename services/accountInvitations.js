'use strict';
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const { registryTransaction, migrateTenant } = require('../db');
const problem = (message,status=400)=>Object.assign(new Error(message),{status});
const validId = id=>typeof id==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id);
async function insertInvitation(client,tenantId,role,targetUserId,actor,minutes=1440) {
    const token=crypto.randomBytes(32).toString('hex');
    const result=await client.query(`INSERT INTO platform.invitations (token_hash,tenant_id,role,target_user_id,expires_at)
        VALUES ($1,$2,$3,$4,NOW()+($5::int * interval '1 minute')) RETURNING id,expires_at`,
    [crypto.createHash('sha256').update(token).digest('hex'),tenantId,role,targetUserId,minutes]);
    await client.query(`INSERT INTO platform.audit_log (actor_id,action,resource_id) VALUES ($1,'ISSUE_ACCOUNT_INVITATION',$2)`,[actor,result.rows[0].id]);
    return { invitation_id:result.rows[0].id,invitation_token:token,expires_at:result.rows[0].expires_at };
}
async function inviteIsp(body,actor) {
    if (!validId(body?.tenant_id)) throw problem('Select an ISP.');
    return registryTransaction(async client=>{
        const tenant=await client.query("SELECT id FROM platform.tenants WHERE id=$1 AND status='ACTIVE' FOR SHARE",[body.tenant_id]);
        if (!tenant.rowCount) throw problem('An active ISP is required.',409);
        return insertInvitation(client,body.tenant_id,'ISP_ADMIN',null,actor);
    });
}
async function onboardIsp(body,actor) {
    const {name,slug}=body||{};
    if(typeof name!=='string'||!name.trim()||name.length>200||typeof slug!=='string'||!/^[a-z0-9][a-z0-9-]{1,62}$/.test(slug)) throw problem('Provide ISP name and lowercase portal identifier.');
    const id=crypto.randomUUID();
    return registryTransaction(async client=>{
        const tenant=(await client.query('INSERT INTO platform.tenants (id,slug,name,schema_name) VALUES ($1,$2,$3,$4) RETURNING id,name,slug,status',[id,slug,name.trim(),'isp_'+id.replace(/-/g,'')])).rows[0];
        await migrateTenant(client,'isp_'+id.replace(/-/g,''));
        const invitation=await insertInvitation(client,id,'ISP_ADMIN',null,actor);
        await client.query(`INSERT INTO platform.audit_log (actor_id,action,resource_id) VALUES ($1,'ONBOARD_ISP_WITH_INVITATION',$2)`,[actor,id]);
        return {tenant,...invitation};
    });
}
async function inviteReset(userId,actor) {
    if(!validId(userId)) throw problem('Invalid user.');
    return registryTransaction(async client=>{
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('owner-setup',0))");
        const user=(await client.query("SELECT id,tenant_id FROM platform.users WHERE id=$1 AND role='ISP_ADMIN' AND is_active=TRUE FOR UPDATE",[userId])).rows[0];
        if(!user) throw problem('ISP administrator not found.',404);
        await client.query('UPDATE platform.invitations SET used_at=NOW() WHERE target_user_id=$1 AND used_at IS NULL',[user.id]);
        return insertInvitation(client,user.tenant_id,'ISP_ADMIN',user.id,actor);
    });
}
async function ownerSetupInvitation() {
    return registryTransaction(async client=>{
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('owner-setup',0))");
        const owners=(await client.query("SELECT id FROM platform.users WHERE role='SUPER_ADMIN' ORDER BY created_at FOR UPDATE")).rows;
        if(owners.length>1) throw problem('Multiple owners exist; use an explicit administrator recovery procedure.');
        // This function is only invoked by a trusted local CLI, never an HTTP route.
        await client.query("UPDATE platform.invitations SET used_at=NOW() WHERE role='SUPER_ADMIN' AND used_at IS NULL");
        return insertInvitation(client,null,'SUPER_ADMIN',owners[0]?.id||null,owners[0]?.id||null,30);
    });
}
async function activateAccount(body) {
    const {token,username,password}=body||{};
    if(typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token)||typeof username!=='string'||!/^[a-z0-9][a-z0-9._@-]{2,99}$/.test(username)||typeof password!=='string'||password.length<12||Buffer.byteLength(password)>72) throw problem('Valid invitation, lowercase username and password of 12-72 bytes required.');
    const hash=await bcrypt.hash(password,12);
    return registryTransaction(async client=>{
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('owner-setup',0))");
        const invite=(await client.query(`SELECT * FROM platform.invitations WHERE token_hash=$1 FOR UPDATE`,[crypto.createHash('sha256').update(token).digest('hex')])).rows[0];
        if(!invite||invite.used_at||invite.revoked_at||new Date(invite.expires_at)<=new Date()) throw problem('This invitation has expired or was already used.',410);
        if(invite.tenant_id) {
            const tenant=await client.query("SELECT id FROM platform.tenants WHERE id=$1 AND status='ACTIVE' FOR SHARE",[invite.tenant_id]);
            if(!tenant.rowCount) throw problem('This ISP is unavailable.',409);
        }
        let user;
        if(invite.target_user_id) {
            user=(await client.query(`UPDATE platform.users SET username=$1,password_hash=$2,token_version=token_version+1
                WHERE id=$3 AND role=$4 AND tenant_id IS NOT DISTINCT FROM $5 AND is_active=TRUE RETURNING id,role`,[username,hash,invite.target_user_id,invite.role,invite.tenant_id])).rows[0];
            if(!user) throw problem('This account is unavailable.',409);
        } else {
            if(invite.role==='SUPER_ADMIN') {
                await client.query("SELECT pg_advisory_xact_lock(hashtextextended('owner-setup',0))");
                if((await client.query("SELECT id FROM platform.users WHERE role='SUPER_ADMIN'")).rowCount) throw problem('Owner setup is no longer available.',409);
            }
            user=(await client.query('INSERT INTO platform.users (username,password_hash,role,tenant_id) VALUES ($1,$2,$3,$4) RETURNING id,role',[username,hash,invite.role,invite.tenant_id])).rows[0];
        }
        await client.query('UPDATE platform.invitations SET used_at=NOW(),target_user_id=COALESCE(target_user_id,$2) WHERE id=$1',[invite.id,user.id]);
        await client.query(`INSERT INTO platform.audit_log (actor_id,action,resource_id) VALUES ($1,'ACTIVATE_ACCOUNT',$2)`,[user.id,invite.id]);
        return { activated:true,username,portal:user.role==='SUPER_ADMIN'?'/platform/':'/admin/' };
    });
}
async function replaceInvitation(id,actor,revokeOnly=false) {
    if(!validId(id)) throw problem('Invalid invitation.');
    return registryTransaction(async client=>{
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('owner-setup',0))");
        const invite=(await client.query("SELECT * FROM platform.invitations WHERE id=$1 AND role='ISP_ADMIN' FOR UPDATE",[id])).rows[0];
        if(!invite||invite.used_at||invite.revoked_at) throw problem('Invitation is already accepted or cancelled.',409);
        await client.query('UPDATE platform.invitations SET revoked_at=NOW() WHERE id=$1',[id]);
        await client.query(`INSERT INTO platform.audit_log (actor_id,action,resource_id) VALUES ($1,'REVOKE_INVITATION',$2)`,[actor,id]);
        if(revokeOnly)return {revoked:true};
        const tenant=await client.query("SELECT id FROM platform.tenants WHERE id=$1 AND status='ACTIVE' FOR SHARE",[invite.tenant_id]);
        if(!tenant.rowCount)throw problem('ISP is unavailable.',409);
        return insertInvitation(client,invite.tenant_id,'ISP_ADMIN',invite.target_user_id,actor);
    });
}
module.exports={inviteIsp,onboardIsp,inviteReset,ownerSetupInvitation,activateAccount,replaceInvitation};
