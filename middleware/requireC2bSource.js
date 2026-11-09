'use strict';
const net=require('net');
// C2B credits money: unlike the legacy STK guard, an empty allowlist is never accepted.
// The reverse proxy must strip untrusted forwarding headers and enforce the same list.
function requireC2bSource(req,res,next){
    const allowed=(process.env.MPESA_C2B_TRUSTED_IPS||'').split(',').map(x=>x.trim()).filter(Boolean);
    if(!allowed.length||allowed.some(ip=>!net.isIP(ip)))return res.status(503).json({ResultCode:1,ResultDesc:'C2B source verification is not configured.'});
    const source=(req.ip||'').replace(/^::ffff:/,'');
    if(!allowed.includes(source))return res.status(403).json({ResultCode:1,ResultDesc:'Untrusted source.'});return next();
}
module.exports={requireC2bSource};
