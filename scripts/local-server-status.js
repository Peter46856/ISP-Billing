'use strict';
const http = require('http');
function inspectLocalServer(port) {
    return new Promise(resolve => {
        const req = http.get({ hostname:'127.0.0.1', port, path:'/health', agent:false, timeout:2000 }, res => {
            let body='';
            res.on('data', chunk => { body += chunk; if(body.length>16384) req.destroy(); });
            res.on('end', () => {
                try { const data=JSON.parse(body); resolve({ listening:true, project:data.application==='hotspot-billing', healthy:data.status==='ok' }); }
                catch(_err){ resolve({listening:true,project:false,healthy:false}); }
            });
            res.on('error',()=>resolve({listening:true,project:false,healthy:false}));
        });
        req.on('timeout',()=>req.destroy());
        req.on('error',err=>resolve({listening:err.code!=='ECONNREFUSED',project:false,healthy:false}));
    });
}
module.exports={inspectLocalServer};
