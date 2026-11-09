'use strict';

function addDays(isoDate, days) {
    const [year, month, day] = String(isoDate).slice(0, 10).split('-').map(Number);
    return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function reachedStages(dueDate, asOf) {
    const due = String(dueDate).slice(0, 10);
    const today = String(asOf).slice(0, 10);
    const stages = ['GRACE'];
    if (due <= addDays(today, 3)) stages.push('DUE_SOON');
    if (due <= today) stages.push('OVERDUE');
    return stages;
}

function applyRestriction(current, change) {
    const next = {
        manual_hold: Boolean(current.manual_hold),
        admin_disabled: Boolean(current.admin_disabled),
    };
    if (change.code === 'MANUAL') next.manual_hold = Boolean(change.enabled);
    if (change.code === 'ADMIN') next.admin_disabled = Boolean(change.enabled);
    return next;
}

function effectiveTenantStatus(restrictions) {
    return restrictions.manual_hold || restrictions.admin_disabled ? 'SUSPENDED' : 'ACTIVE';
}

module.exports = { reachedStages, applyRestriction, effectiveTenantStatus };
