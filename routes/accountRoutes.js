'use strict';
const router=require('express').Router();
const {activationLimiter}=require('../middleware/rateLimiter');
router.use((_req,res,next)=>{res.set('Cache-Control','no-store');next();});
router.post('/activate',activationLimiter,async(req,res)=>{
    if(!require('../utils/tenantContext').enabled()) return res.status(503).json({error:'Account setup is unavailable.'});
    try{return res.json(await require('../services/accountInvitations').activateAccount(req.body));}
    catch(err){return res.status(err.status||(err.code==='23505'?409:500)).json({error:err.status?err.message:err.code==='23505'?'Username is already in use. Choose another.':'Account setup failed. You may retry the same invitation.'});}
});
module.exports=router;
