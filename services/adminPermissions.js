'use strict';

/**
 * services/adminPermissions.js
 *
 * Capability catalogue for ISP staff accounts. ISP_ADMIN and SUPER_ADMIN keep
 * full access without any rows in platform.user_permissions; ISP_STAFF is
 * denied by default and receives only the capabilities listed here.
 *
 * Each capability is `<area>.read` or `<area>.write`. Reports have a separate
 * `reports.export` capability so an operator can let staff view figures
 * without downloading subscriber data.
 */

const AREAS = ['subscribers', 'plans', 'billing', 'payments', 'reports', 'network', 'cpe', 'settings'];
const ALL_PERMISSIONS = AREAS.flatMap(area => area === 'reports'
    ? ['reports.read', 'reports.export']
    : [`${area}.read`, `${area}.write`]);

const UNMAPPED = '__unmapped__';

function isKnownPermission(value) {
    return typeof value === 'string' && ALL_PERMISSIONS.includes(value);
}

function validatePermissions(value) {
    if (!Array.isArray(value) || value.some(permission => !isKnownPermission(permission))) {
        throw Object.assign(new Error('Select one or more valid staff permissions.'), { status: 400 });
    }
    return [...new Set(value)].sort();
}

/**
 * Returns the capability required for an admin API route, null when the route
 * is intentionally available to every authenticated account, or UNMAPPED when
 * a newly added route has not been classified yet. Unmapped routes are denied
 * for staff rather than silently exposed.
 */
function permissionFor(method, path) {
    const verb = method === 'GET' || method === 'HEAD' ? 'read' : 'write';
    if (path === '/me' || path === '/password' || path === '/login') return null;
    if (path === '/reports/summary') return 'reports.read';
    if (path === '/reports/export') return 'reports.export';
    if (path === '/platform-subscription') return 'billing.read';
    if (path === '/platform-subscription/payment-intents') return 'billing.write';
    if (path === '/setup-status') return 'settings.read';
    if (/^\/subscribers\/[^/]+\/(invoices|receipts|credit-notes)(?:\/|$)/.test(path)) return 'billing.' + verb;
    if (/^\/subscribers(?:\/|$)/.test(path)) return 'subscribers.' + verb;
    if (/^\/services\/[^/]+\/vouchers(?:\/|$)/.test(path)) return 'subscribers.' + verb;
    if (/^\/vouchers\//.test(path) || /^\/notifications\//.test(path)) return 'subscribers.write';
    if (/^\/plans(?:\/|$)/.test(path)) return 'plans.' + verb;
    if (/^\/(customer-balances|expenses|service-connections)(?:\/|$)/.test(path)) return path.startsWith('/service-connections') ? 'subscribers.read' : 'billing.' + verb;
    if (/^\/(invoices|billing-receipts|allocations|credit-notes)(?:\/|$)/.test(path)) return 'billing.' + verb;
    if (/^\/support-tickets(?:\/|$)/.test(path)) return 'subscribers.' + verb;
    if (/^\/traffic-logs(?:\/|$)/.test(path)) return 'network.read';
    if (/^\/(transactions|payment-events|settlement-imports|paybill-payments)(?:\/|$)/.test(path)) return 'payments.' + verb;
    if (/^\/(routers|provisioning-queue|fraud-alerts|radius-sessions)(?:\/|$)/.test(path)) return 'network.' + verb;
    if (/^\/services\/[^/]+\/(sessions|network|network-state|radius-policy|login-reservations)(?:\/|$)/.test(path)) return 'network.' + verb;
    if (/^\/(cpe|acs)(?:\/|$)/.test(path)) return 'cpe.' + verb;
    if (/^\/gateways(?:\/|$)/.test(path)) return 'settings.' + verb;
    if (/^\/services\/[^/]+\/(billing-policy|restrictions)(?:\/|$)/.test(path)) return 'settings.' + verb;
    if (/^\/services(?:\/|$)/.test(path)) return 'subscribers.' + verb;
    if (/^\/staff(?:\/|$)/.test(path)) return null; // guarded by the admin-only middleware on those routes
    return UNMAPPED;
}

module.exports = { ALL_PERMISSIONS, UNMAPPED, isKnownPermission, validatePermissions, permissionFor };
