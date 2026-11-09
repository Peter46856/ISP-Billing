'use strict';
const http=require('http');
const {inspectLocalServer}=require('../scripts/local-server-status');
async function serve(response,fn){
    const server=http.createServer((_req,res)=>{res.end(response);});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    try{return await fn(server.address().port);}finally{await new Promise(resolve=>server.close(resolve));}
}
test('recognizes a healthy running project without starting another process',async()=>{
    await serve(JSON.stringify({application:'hotspot-billing',status:'ok'}),async port=>{
        expect(await inspectLocalServer(port)).toEqual({listening:true,project:true,healthy:true});
    });
});
test('distinguishes another HTTP application occupying the port',async()=>{
    await serve('another application',async port=>{expect(await inspectLocalServer(port)).toEqual({listening:true,project:false,healthy:false});});
});
test('a project with degraded health is not reported as healthy',async()=>{
    await serve(JSON.stringify({application:'hotspot-billing',status:'degraded'}),async port=>{expect(await inspectLocalServer(port)).toEqual({listening:true,project:true,healthy:false});});
});
test('closed port permits a fresh startup',async()=>{
    let port;
    await serve('{}',async p=>{port=p;});
    expect((await inspectLocalServer(port)).listening).toBe(false);
});
