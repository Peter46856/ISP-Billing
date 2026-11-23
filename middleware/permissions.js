'use strict';

/**
 * middleware/permissions.js
 *
 * Enforces ISP staff capabilities on the admin API. Full administrators
 * (legacy single-admin, ISP_ADMIN and SUPER_ADMIN) bypass this check. Staff
 * permissions are loaded from the registry on every request, so a permission
 * change takes effect without waiting for the token to expire.
 */

const { UNMAPPED } = require('../services/adminPermissions');

function isFullAdmin(req) {
    return !!req.admin && ['admin', 'ISP_ADMIN', 'SUPER_ADMIN'].includes(req.admin.role);
}

function requirePermission(permission) {
    return (req, res, next) => {
        // A null capability marks routes intentionally open to every
        // authenticated account (for example /me and password changes).
        if (permission === null || isFullAdmin(req)) return next();
        const granted = Array.isArray(req.admin && req.admin.permissions) ? req.admin.permissions : [];
        if (permission === UNMAPPED || !granted.includes(permission)) {
            return res.status(403).json({ error: 'Your staff account does not have permission for this action.' });
        }
        return next();
    };
}

function requireIspAdmin(req, res, next) {
    if (req.admin && req.admin.role === 'ISP_ADMIN') return next();
    return res.status(403).json({ error: 'Only the ISP administrator can manage staff accounts.' });
}

module.exports = { isFullAdmin, requirePermission, requireIspAdmin };
