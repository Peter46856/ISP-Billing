'use strict';
const crypto = require('crypto');
const config = require('../config/env');
function radiusBridgeAuth(req, res, next) {
    res.set('Cache-Control', 'no-store');
    let token = config.radius.bridgeToken;
    const tenant = require('../utils/tenantContext').currentTenant();
    if (require('../utils/tenantContext').enabled() && tenant && (!tenant.legacy_config || tenant.radius_token_hash)) {
        const auth = req.get('Authorization') || '';
        const decoded = auth.startsWith('Basic ') ? Buffer.from(auth.slice(6), 'base64').toString('utf8') : '';
        token = decoded.startsWith('billing:') ? decoded.slice(8) : '';
        const digest = crypto.createHash('sha256').update(token).digest('hex');
        if (!tenant.radius_token_hash || !crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(tenant.radius_token_hash))) return res.status(403).json({ error: 'Forbidden.' });
    }
    if (token.length < 32) return res.status(503).json({ error: 'RADIUS bridge is not configured.' });
    // Use the socket peer, not a caller-controlled forwarding header.
    const ip = (req.socket.remoteAddress || '').replace('::ffff:', '');
    const actual = crypto.createHash('sha256').update(req.get('Authorization') || '').digest();
    const expected = crypto.createHash('sha256').update('Basic ' + Buffer.from('billing:' + token).toString('base64')).digest();
    if (!config.radius.allowedIps.includes(ip) || !crypto.timingSafeEqual(actual, expected)) return res.status(403).json({ error: 'Forbidden.' });
    return next();
}
module.exports = { radiusBridgeAuth };
