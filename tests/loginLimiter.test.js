'use strict';
const express=require('express');
const request=require('supertest');
function createApp(){
    jest.resetModules();
    const {loginLimiter,platformLoginLimiter,activationLimiter}=require('../middleware/rateLimiter');
    const app=express();app.use(express.json());
    const handler=(req,res)=>res.status(req.body.status||401).json({ok:req.body.status===200});
    app.post('/isp',loginLimiter,handler);app.post('/owner',platformLoginLimiter,handler);app.post('/activate',activationLimiter,handler);
    return app;
}
test('five rejected attempts are allowed, sixth returns a retry within 60 seconds',async()=>{
    const app=createApp();
    for(let n=0;n<5;n++)expect((await request(app).post('/owner').send({})).status).toBe(401);
    const blocked=await request(app).post('/owner').send({});expect(blocked.status).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);expect(Number(blocked.headers['retry-after'])).toBeLessThanOrEqual(60);
    expect(blocked.body.retry_after_seconds).toBeLessThanOrEqual(60);
});
test('successful logins and service outages do not consume attempts',async()=>{
    const app=createApp();
    for(let n=0;n<7;n++)expect((await request(app).post('/owner').send({status:200})).status).toBe(200);
    for(let n=0;n<7;n++)expect((await request(app).post('/owner').send({status:503})).status).toBe(503);
    for(let n=0;n<5;n++)expect((await request(app).post('/owner').send({})).status).toBe(401);
});
test('activation and the two login portals have independent attempt counters',async()=>{
    const app=createApp();
    for(let n=0;n<5;n++)await request(app).post('/activate').send({status:410});
    expect((await request(app).post('/activate').send({status:410})).status).toBe(429);
    expect((await request(app).post('/owner').send({})).status).toBe(401);
    expect((await request(app).post('/isp').send({})).status).toBe(401);
});
