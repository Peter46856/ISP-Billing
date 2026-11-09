'use strict';
const net = require('net');
const dgram = require('dgram');
async function tcp(port) {
    await new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => server.close(resolve));
    });
}
async function udp(port) {
    await new Promise((resolve, reject) => {
        const socket = dgram.createSocket('udp4');
        socket.once('error', reject);
        socket.bind(port, '127.0.0.1', () => socket.close(resolve));
    });
}
(async () => {
    for (const port of [15432, 14000]) await tcp(port);
    for (const port of [18120, 18130]) await udp(port);
})().catch(() => { console.error('Lab port is already occupied; refusing to use an existing service.'); process.exitCode = 1; });
