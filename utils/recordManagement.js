'use strict';

/**
 * Shared validation for destructive administrative actions.
 *
 * Every operation that can remove or hide a record needs a durable reason and
 * an explicit typed confirmation of the record's human-readable reference.
 * Financial tables are deliberately never exposed through these helpers; their
 * corrections remain compensating, audited ledger entries.
 */

function problem(message, status = 400) {
    return Object.assign(new Error(message), { status });
}

function validReason(value) {
    return typeof value === 'string' && value.trim().length >= 10 && value.length <= 1000;
}

function requireReason(value) {
    if (!validReason(value)) throw problem('A reason of 10-1000 characters is required.');
    return value.trim();
}

function requireConfirmation(value, expected) {
    if (typeof value !== 'string' || !expected || value.trim() !== String(expected).trim()) {
        throw problem('Type the record reference exactly to confirm this action.');
    }
    return value.trim();
}

async function audit(client, req, action, resourceType, resourceId, details) {
    await client.query(`INSERT INTO admin_audit_log (admin_username, action, resource_type, resource_id, details_json, ip_address)
        VALUES ($1, $2, $3, $4, $5, $6)`,
    [req.admin?.sub || 'unknown', action, resourceType, String(resourceId), JSON.stringify(details || {}), req.ip]);
}

module.exports = { problem, validReason, requireReason, requireConfirmation, audit };
