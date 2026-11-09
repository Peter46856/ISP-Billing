'use strict';

/**
 * middleware/verifyMpesaSource.js
 *
 * Defense-in-depth check on the M-Pesa webhook: verifies the request's
 * source IP against MPESA_TRUSTED_IPS (Safaricom's published Daraja
 * outbound ranges). This does NOT replace network-level allowlisting at
 * your reverse proxy / Cloudflare Tunnel / firewall — that control is
 * what stops traffic reaching this process at all. This middleware exists
 * so that a misconfigured or bypassed proxy still cannot make the app
 * settle a forged callback.
 *
 * Fail-closed in production:
 *   - allowlist configured + untrusted source -> 403
 *   - allowlist EMPTY in production            -> 503 (never fail open)
 *   - allowlist empty in dev/test              -> warn once and pass, so a
 *     fresh local checkout can still exercise the payment flow.
 *
 * Entries may be exact IPs ("196.201.214.10"), CIDR blocks
 * ("196.201.214.0/24", "2c0f:...::/32"), or legacy display prefixes
 * ("196.201.") used by older deployments.
 */

const net = require('net');
const config = require('../config/env');
const logger = require('../utils/logger');

let hasWarnedEmptyAllowlist = false;

function getClientIp(req) {
    // When behind a reverse proxy/tunnel, config.server.trustProxy must be
    // enabled for req.ip to reflect the real client instead of the proxy.
    return req.ip || req.connection?.remoteAddress || '';
}

function normalizeIp(ip) {
    let value = String(ip || '').trim();
    if (value.startsWith('::ffff:')) value = value.slice(7); // IPv4-mapped IPv6
    if (value.startsWith('[') && value.includes(']')) value = value.slice(1, value.indexOf(']'));
    const zone = value.indexOf('%');
    if (zone !== -1) value = value.slice(0, zone);
    return value;
}

function parseEntry(entry) {
    const value = normalizeIp(entry);
    if (!value) return null;

    const slash = value.indexOf('/');
    if (slash !== -1) {
        const address = value.slice(0, slash);
        const prefix = Number(value.slice(slash + 1));
        const family = net.isIP(address);
        if (!family || !Number.isInteger(prefix)) return null;
        if (prefix < 0 || prefix > (family === 4 ? 32 : 128)) return null;
        return { type: 'cidr', address, prefix, family: family === 4 ? 'ipv4' : 'ipv6' };
    }

    const family = net.isIP(value);
    if (family) return { type: 'ip', address: value, family: family === 4 ? 'ipv4' : 'ipv6' };

    // Legacy prefix syntax such as "196.201." — supported for existing
    // installs, but CIDR is preferred. Anything that is neither a valid IP,
    // CIDR block, nor a dotted prefix is rejected as malformed.
    if (value.endsWith('.') && /^(?:\d{1,3}\.){1,4}$/.test(value)) {
        const octets = value.slice(0, -1).split('.').map(Number);
        if (octets.every((octet) => octet >= 0 && octet <= 255)) {
            return { type: 'prefix', value };
        }
    }
    return null;
}

function isValidEntry(entry) {
    return Boolean(parseEntry(entry));
}

function isIpAllowed(ip, allowlist) {
    const client = normalizeIp(ip);
    if (!client) return false;
    const family = net.isIP(client);
    const blockList = new net.BlockList();

    for (const entry of allowlist || []) {
        const parsed = parseEntry(entry);
        if (!parsed) continue;
        if (parsed.type === 'prefix') {
            if (client.startsWith(parsed.value)) return true;
        } else if (parsed.type === 'ip') {
            blockList.addAddress(parsed.address, parsed.family);
        } else {
            blockList.addSubnet(parsed.address, parsed.prefix, parsed.family);
        }
    }

    if (!family) return false;
    return blockList.check(client, family === 4 ? 'ipv4' : 'ipv6');
}

/**
 * Pure decision helper, exported so the policy can be unit-tested without
 * mutating module state or process.env.
 */
function evaluateSource({ ip, allowlist, production }) {
    const list = Array.isArray(allowlist) ? allowlist.filter(Boolean) : [];
    if (list.length === 0) {
        return production
            ? { allowed: false, reason: 'unconfigured' }
            : { allowed: true, reason: 'fail-open-dev' };
    }
    return isIpAllowed(ip, list)
        ? { allowed: true, reason: null }
        : { allowed: false, reason: 'untrusted' };
}

function verifyMpesaSource(req, res, next) {
    const result = evaluateSource({
        ip: getClientIp(req),
        allowlist: config.mpesaTrustedIps,
        production: config.isProduction,
    });

    if (result.allowed) {
        if (result.reason === 'fail-open-dev' && !hasWarnedEmptyAllowlist) {
            logger.warn(
                '[MPESA IP CHECK] MPESA_TRUSTED_IPS is empty — source-IP verification is DISABLED outside production. ' +
                'Populate it with Safaricom\'s published Daraja ranges before deploying.'
            );
            hasWarnedEmptyAllowlist = true;
        }
        return next();
    }

    if (result.reason === 'unconfigured') {
        if (!hasWarnedEmptyAllowlist) {
            logger.error(
                '[MPESA IP CHECK] MPESA_TRUSTED_IPS is empty in production. ' +
                'Refusing all M-Pesa callbacks (503) until Safaricom\'s Daraja ranges are configured.'
            );
            hasWarnedEmptyAllowlist = true;
        }
        return res.status(503).json({
            ResultCode: 1,
            ResultDesc: 'Payment callback verification is not configured.',
        });
    }

    logger.warn({ clientIp: normalizeIp(getClientIp(req)) }, '[MPESA IP CHECK] Rejected callback from untrusted source IP.');
    return res.status(403).json({ ResultCode: 1, ResultDesc: 'Untrusted source.' });
}

module.exports = { verifyMpesaSource, isIpAllowed, evaluateSource, normalizeIp, isValidEntry };
