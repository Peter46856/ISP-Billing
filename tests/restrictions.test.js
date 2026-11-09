'use strict';

const { reachedStages, applyRestriction, effectiveTenantStatus } = require('../services/restrictions');
const { changesFromBody } = require('../services/tenantRestrictions');

test('open invoice notices advance from grace to overdue without dropping earlier stages', () => {
    expect(reachedStages('2026-11-20', '2026-11-06')).toEqual(['GRACE']);
    expect(reachedStages('2026-11-08', '2026-11-06')).toEqual(['GRACE', 'DUE_SOON']);
    expect(reachedStages('2026-11-06', '2026-11-06')).toEqual(['GRACE', 'DUE_SOON', 'OVERDUE']);
});

test('clearing a manual hold leaves an administrative disable in force', () => {
    const next = applyRestriction({ manual_hold: true, admin_disabled: true }, { code: 'MANUAL', enabled: false });
    expect(next).toEqual({ manual_hold: false, admin_disabled: true });
    expect(effectiveTenantStatus(next)).toBe('SUSPENDED');
    expect(effectiveTenantStatus(applyRestriction(next, { code: 'ADMIN', enabled: false }))).toBe('ACTIVE');
});

test('portal suspend and admin disable map to independent changes', () => {
    expect(changesFromBody({ status: 'ACTIVE', restriction: 'ADMIN', enabled: true })).toEqual([
        { code: 'MANUAL', enabled: false },
        { code: 'ADMIN', enabled: true },
    ]);
    expect(changesFromBody({ restriction: 'ADMIN', enabled: false })).toEqual([{ code: 'ADMIN', enabled: false }]);
});
