'use strict';
const config = require('../config/env');
const { isIpAllowed, isValidEntry, normalizeIp } = require('./verifyMpesaSource');

// Read the live environment first so operational changes and tests behave
// predictably; fall back to the validated config snapshot.
function configuredIps() {
    const raw = process.env.MPESA_C2B_TRUSTED_IPS;
    if (typeof raw === 'string') return raw.split(',').map(value => value.trim()).filter(Boolean);
    return config.c2bTrustedIps;
}

// C2B credits money: unlike the legacy STK guard, an empty or malformed
// allowlist is never accepted. The reverse proxy must strip untrusted
// forwarding headers and enforce the same list.
function requireC2bSource(req, res, next) {
    const allowed = configuredIps();
    if (!allowed.length || allowed.some(ip => !isValidEntry(ip))) {
        return res.status(503).json({ ResultCode: 1, ResultDesc: 'C2B source verification is not configured.' });
    }
    const source = normalizeIp(req.ip || '');
    if (!isIpAllowed(source, allowed)) return res.status(403).json({ ResultCode: 1, ResultDesc: 'Untrusted source.' });
    return next();
}
module.exports = { requireC2bSource };
