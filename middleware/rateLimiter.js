'use strict';

/**
 * middleware/rateLimiter.js
 * Per-route-class rate limiting. Previously absent entirely, which left
 * /api/payments/initiate (an STK-push trigger that costs real money in
 * aggregator/Daraja fees if abused) and /webhooks/* fully unthrottled.
 */

const rateLimit = require('express-rate-limit');
const config = require('../config/env');

/**
 * Public portal API — plans, payment initiation, status polling.
 * Keyed by IP; on a hotspot LAN this is the client's own device IP
 * (NAT'd by the router per-client on most MikroTik hotspot setups),
 * so this naturally throttles per-device abuse.
 */
const publicApiLimiter = rateLimit({
    windowMs: config.rateLimit.windowMs,
    max: config.rateLimit.publicMax,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests. Please wait a moment and try again.' },
});

/**
 * Payment initiation specifically gets a tighter limit than general
 * public API reads, since each call can trigger a billed STK push.
 */
const paymentInitiationLimiter = rateLimit({
    windowMs: config.rateLimit.windowMs,
    max: Math.min(10, config.rateLimit.publicMax),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many payment attempts. Please wait a minute before trying again.' },
});

/**
 * Webhook endpoints — higher ceiling since Safaricom/aggregators retry
 * automatically, but still bounded to blunt a flood of forged requests
 * from reaching the DB transaction lock in transactionProcessor.js.
 */
const webhookLimiter = rateLimit({
    windowMs: config.rateLimit.windowMs,
    max: config.rateLimit.webhookMax,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Rate limit exceeded.' },
});

/**
 * Admin API — login attempts especially need throttling to blunt
 * credential brute-forcing against the single admin account.
 */
const adminLimiter = rateLimit({
    windowMs: config.rateLimit.windowMs,
    max: config.rateLimit.adminMax,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many admin requests. Please wait a moment.' },
});

// Independent stores prevent signup, ISP login and owner login from consuming
// one another's allowance. Successful requests and service outages do not count.
function credentialLimiter() {
    return rateLimit({
        windowMs: 60000,
        max: 5,
        standardHeaders: true,
        legacyHeaders: false,
        skipSuccessfulRequests: true,
        requestWasSuccessful: (_req, res) => ![400,401,403,409,410,429].includes(res.statusCode),
        handler: (req, res) => {
            const seconds = Math.max(1, Math.ceil(((req.rateLimit.resetTime?.getTime() || Date.now() + 60000) - Date.now()) / 1000));
            res.set('Retry-After', String(seconds));
            return res.status(429).json({ error: 'Five unsuccessful attempts. Try again in ' + seconds + ' seconds.', retry_after_seconds: seconds });
        },
    });
}
const loginLimiter = credentialLimiter();
const platformLoginLimiter = credentialLimiter();
const activationLimiter = credentialLimiter();
module.exports = { publicApiLimiter, paymentInitiationLimiter, webhookLimiter, adminLimiter, loginLimiter, platformLoginLimiter, activationLimiter };
