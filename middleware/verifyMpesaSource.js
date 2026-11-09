'use strict';

/**
 * middleware/verifyMpesaSource.js
 *
 * Defense-in-depth check on the M-Pesa webhook: verifies the request's
 * source IP against MPESA_TRUSTED_IPS (populated from Safaricom's
 * published Daraja outbound IP ranges). This does NOT replace proper
 * network-level allowlisting at your reverse proxy / Cloudflare Tunnel /
 * firewall — that infrastructure-level control is what actually stops
 * traffic from reaching this process at all, and must be configured
 * separately (see the deployment guide). This middleware exists so that
 * if network-level allowlisting is ever misconfigured or bypassed, the
 * application still refuses to process an untrusted callback.
 *
 * If MPESA_TRUSTED_IPS is left empty in .env, this middleware logs a
 * loud warning and passes every request through — fail-open on an empty
 * allowlist is intentional so a fresh deployment doesn't lock itself out
 * before the operator has copied Safaricom's IP list in, but it means
 * this control is NOT active until configured. Check the startup log.
 */

const config = require('../config/env');
const logger = require('../utils/logger');

let hasWarnedEmptyAllowlist = false;

function getClientIp(req) {
    // When behind a reverse proxy/tunnel (Cloudflare, Nginx), the real
    // client IP arrives via X-Forwarded-For. config.server.trustProxy
    // must be enabled (see server.js `app.set('trust proxy', ...)`) for
    // req.ip to reflect this correctly rather than the proxy's own IP.
    return req.ip || req.connection?.remoteAddress || '';
}

function isIpAllowed(ip, allowlist) {
    // Supports exact IPs and simple CIDR-less prefix matches
    // (e.g. "196.201." to match a whole Safaricom block). For full CIDR
    // support, replace this with the 'ip-cidr' or 'netmask' npm package.
    return allowlist.some((entry) => ip === entry || ip.startsWith(entry));
}

function verifyMpesaSource(req, res, next) {
    const allowlist = config.mpesaTrustedIps;

    if (!allowlist || allowlist.length === 0) {
        if (!hasWarnedEmptyAllowlist) {
            logger.warn(
                '[MPESA IP CHECK] MPESA_TRUSTED_IPS is empty — source-IP verification is DISABLED. ' +
                'Configure it in .env with Safaricom\'s published Daraja outbound IP ranges before going to production.'
            );
            hasWarnedEmptyAllowlist = true;
        }
        return next();
    }

    const clientIp = getClientIp(req).replace('::ffff:', ''); // normalize IPv4-mapped IPv6

    if (!isIpAllowed(clientIp, allowlist)) {
        logger.warn({ clientIp }, '[MPESA IP CHECK] Rejected callback from untrusted source IP.');
        // Still return 200 with a Daraja-compatible ack shape so Safaricom
        // doesn't retry-storm us over what could be a legitimate but
        // misconfigured-allowlist edge case — but we never process the body.
        return res.status(200).json({ ResultCode: 1, ResultDesc: 'Rejected: untrusted source.' });
    }

    return next();
}

module.exports = { verifyMpesaSource };
