import { api } from '../core/api.js';
import { badge, button, el, field, getLoader, panel, reason, table } from '../core/dom.js';
import { archivedToggle, archiveRecord, modal, restoreRecord } from '../core/forms.js';
import { state } from '../core/state.js';

export const planTypeOf = plan => plan.plan_type || 'HOTSPOT';
const durationUnits = [['minutes', 'Minutes'], ['hours', 'Hours']];
const cycleUnits = [['days', 'Days'], ['months', 'Months (30 days)']];

export const formatPlanDuration = plan => {
    if (planTypeOf(plan) === 'PPPOE') return plan.billing_cycle_days ? plan.billing_cycle_days + ' days' : '—';
    const mins = Number(plan.session_duration_mins);
    if (!mins) return '—';
    if (mins < 60) return mins + ' min';
    if (mins < 1440 && mins % 60 === 0) return (mins / 60) + (mins === 60 ? ' hour' : ' hours');
    const days = Math.round(mins / 1440);
    return days + (days === 1 ? ' day' : ' days');
};

export const formatDataCap = bytes => {
    if (bytes === null || bytes === undefined || bytes === '') return 'Unlimited';
    const mb = Number(bytes) / (1024 * 1024);
    return mb >= 1024 ? (mb / 1024).toFixed(mb % 1024 ? 1 : 0) + ' GB' : mb.toFixed(mb % 1 ? 1 : 0) + ' MB';
};

export function createPlan(planType = 'HOTSPOT') {
    const hotspot = planType === 'HOTSPOT';
    const fields = [
        field('plan_name', 'Plan name', 'text', { maxLength: 100 }),
        field('price_kes', 'Price in KES', 'number', { min: 0, step: '0.01' }),
        field('speed_limit_up_down', 'Upload / download rate', 'text', { placeholder: '5M/10M', pattern: '[0-9]+[kKmMgG]?/[0-9]+[kKmMgG]?' }),
    ];
    if (hotspot) {
        fields.push(
            field('duration_value', 'Voucher duration', 'number', { value: 30, min: 1, step: 1 }),
            field('duration_unit', 'Duration unit', 'select', { value: 'minutes', options: durationUnits }),
            field('data_cap_mb', 'Data cap in MB (blank = unlimited)', 'number', { required: false, min: 0, step: '0.01', placeholder: '50 MB, or 1024 = 1 GB' })
        );
    } else {
        fields.push(
            field('cycle_value', 'Billing period', 'number', { value: 30, min: 1, step: 1 }),
            field('cycle_unit', 'Period unit', 'select', { value: 'days', options: cycleUnits })
        );
    }
    fields.push(
        field('validity_days', 'Plan validity in days (blank = not set)', 'number', { required: false, min: 1, step: 1 }),
        field('bandwidth_limit_kbps', 'Bandwidth limit in kbps (blank = not set)', 'number', { required: false, min: 1, step: 1 })
    );
    modal(hotspot ? 'Add Hotspot voucher package' : 'Add PPPoE subscription plan',
        hotspot ? 'Prepaid voucher package shown only on the subscriber portal. Duration is in minutes or hours (for example 30 minutes or 24 hours) and a data cap is optional. Creates an /ip hotspot user profile on the router.' : 'Recurring PPPoE subscription plan shown only for PPPoE onboarding. Duration is a billing period in days or months; it has no voucher time limit or data cap. Creates a /ppp profile on the router.',
        fields, d => {
            const body = {
                plan_name: d.plan_name, price_kes: Number(d.price_kes),
                speed_limit_up_down: d.speed_limit_up_down, plan_type: planType,
                validity_days: d.validity_days || null,
                bandwidth_limit_kbps: d.bandwidth_limit_kbps || null,
                is_active: true,
            };
            if (hotspot) {
                const value = Number(d.duration_value);
                const mins = d.duration_unit === 'hours' ? value * 60 : value;
                if (!Number.isInteger(mins) || mins < 1 || mins > 43200) throw new Error('Enter a Hotspot duration between 1 minute and 30 days (43200 minutes).');
                body.session_duration_mins = mins;
                body.data_cap_bytes = d.data_cap_mb === '' || d.data_cap_mb === undefined ? null : Math.round(Number(d.data_cap_mb) * 1024 * 1024);
            } else {
                const value = Number(d.cycle_value);
                const days = d.cycle_unit === 'months' ? value * 30 : value;
                if (!Number.isInteger(days) || days < 1 || days > 366) throw new Error('Enter a PPPoE billing period between 1 day and 366 days (12 months).');
                body.billing_cycle_days = days;
            }
            return api('/plans', 'POST', body);
        }, 'Create ' + (hotspot ? 'Hotspot package' : 'PPPoE plan'));
}

export function editPlan(row) {
    const hotspot = planTypeOf(row) === 'HOTSPOT';
    const mins = Number(row.session_duration_mins || 0);
    const wholeHours = mins > 0 && mins % 60 === 0 ? mins / 60 : null;
    const cycleDays = Number(row.billing_cycle_days || 30);
    const wholeMonths = cycleDays > 30 && cycleDays % 30 === 0 && cycleDays / 30 <= 12 ? cycleDays / 30 : null;
    const fields = [
        field('plan_name', 'Plan name', 'text', { value: row.plan_name, maxLength: 100 }),
        field('price_kes', 'Price in KES', 'number', { value: row.price_kes, min: 0, step: '0.01' }),
        field('speed_limit_up_down', 'Upload / download rate', 'text', { value: row.speed_limit_up_down, pattern: '[0-9]+[kKmMgG]?/[0-9]+[kKmMgG]?' }),
    ];
    if (hotspot) {
        fields.push(
            field('duration_value', 'Voucher duration', 'number', { value: wholeHours && wholeHours <= 720 ? wholeHours : mins, min: 1, step: 1 }),
            field('duration_unit', 'Duration unit', 'select', { value: wholeHours && wholeHours <= 720 ? 'hours' : 'minutes', options: durationUnits }),
            field('data_cap_mb', 'Data cap in MB (blank = unlimited)', 'number', { required: false, value: row.data_cap_bytes == null ? '' : Math.round(Number(row.data_cap_bytes) / (1024 * 1024) * 100) / 100, min: 0, step: '0.01' })
        );
    } else {
        fields.push(
            field('cycle_value', 'Billing period', 'number', { value: wholeMonths || cycleDays, min: 1, step: 1 }),
            field('cycle_unit', 'Period unit', 'select', { value: wholeMonths ? 'months' : 'days', options: cycleUnits })
        );
    }
    fields.push(
        field('validity_days', 'Plan validity in days (blank = not set)', 'number', { required: false, value: row.validity_days ?? '', min: 1, step: 1 }),
        field('bandwidth_limit_kbps', 'Bandwidth limit in kbps (blank = not set)', 'number', { required: false, value: row.bandwidth_limit_kbps ?? '', min: 1, step: 1 }),
        field('is_active', 'Available for new purchases', 'select', { value: String(Boolean(row.is_active)), options: [['true', 'Active'], ['false', 'Inactive']] }),
        reason()
    );
    modal(hotspot ? 'Edit Hotspot voucher package' : 'Edit PPPoE subscription plan', 'Pricing and bandwidth changes affect future purchases, invoices and provisioning only. Issued invoices keep their captured amounts, and existing vouchers keep their purchased terms.', fields, d => {
        const body = {
            plan_name: d.plan_name, price_kes: Number(d.price_kes),
            speed_limit_up_down: d.speed_limit_up_down,
            validity_days: d.validity_days === '' ? null : Number(d.validity_days),
            bandwidth_limit_kbps: d.bandwidth_limit_kbps === '' ? null : Number(d.bandwidth_limit_kbps),
            is_active: d.is_active === 'true', reason: d.reason,
        };
        if (hotspot) {
            const value = Number(d.duration_value);
            const mins = d.duration_unit === 'hours' ? value * 60 : value;
            if (!Number.isInteger(mins) || mins < 1 || mins > 43200) throw new Error('Enter a Hotspot duration between 1 minute and 30 days (43200 minutes).');
            body.session_duration_mins = mins;
            body.data_cap_bytes = d.data_cap_mb === '' ? null : Math.round(Number(d.data_cap_mb) * 1024 * 1024);
        } else {
            const value = Number(d.cycle_value);
            const days = d.cycle_unit === 'months' ? value * 30 : value;
            if (!Number.isInteger(days) || days < 1 || days > 366) throw new Error('Enter a PPPoE billing period between 1 day and 366 days (12 months).');
            body.billing_cycle_days = days;
        }
        return api('/plans/' + row.id, 'PATCH', body);
    }, 'Save plan');
}

export async function plansContent() {
    const data = await api('/plans' + (state.showArchived.plans ? '?include_archived=true' : ''));
    const actions = el('div', undefined, 'actions');
    actions.append(button('Add Hotspot package', () => createPlan('HOTSPOT')),
        button('Add PPPoE plan', () => createPlan('PPPOE'), true),
        archivedToggle('plans', getLoader()));
    const content = panel('Service catalogue', 'Hotspot packages are prepaid vouchers priced per minutes or hours with an optional data cap; PPPoE plans are recurring subscriptions priced per days or months. A plan used by a service or voucher is archived instead of deleted.', actions);
    content.append(table([
        ['Type', r => badge(planTypeOf(r) === 'PPPOE' ? 'PPPOE' : 'HOTSPOT')],
        ['Name', r => r.plan_name],
        ['Price (KES)', r => r.price_kes],
        ['Rate', r => r.speed_limit_up_down],
        ['Duration', r => formatPlanDuration(r)],
        ['Data cap', r => planTypeOf(r) === 'PPPOE' ? '—' : formatDataCap(r.data_cap_bytes)],
        ['Validity', r => r.validity_days ? r.validity_days + ' days' : 'Not set'],
        ['Bandwidth', r => r.bandwidth_limit_kbps ? r.bandwidth_limit_kbps + ' kbps' : 'Not set'],
        ['Status', r => {
            const wrap = el('div', undefined, 'actions');
            wrap.append(badge(r.is_active ? 'ACTIVE' : 'INACTIVE'));
            if (r.archived_at) wrap.append(badge('ARCHIVED'));
            return wrap;
        }],
        ['Actions', r => {
            const a = el('div', undefined, 'actions');
            if (r.archived_at) {
                a.append(button('Restore', () => restoreRecord('Restore plan', 'Restoring makes the plan active and available for new purchases again.', '/plans/' + r.id + '/restore', getLoader(), 'Plan restored.'), true));
            } else {
                a.append(button('Edit', () => editPlan(r), true),
                    button('Archive / remove', () => archiveRecord('Archive or remove plan', 'A plan with services or voucher transactions is archived and made inactive. An unused plan is deleted. Issued invoices and purchased vouchers keep their terms. Type the plan name exactly to confirm.', '/plans/' + r.id, r.plan_name, result => result.deleted ? 'Plan deleted.' : 'Plan archived and made inactive.', getLoader()), true));
            }
            return a;
        }],
    ], data.plans, 'No service plans yet. Add a Hotspot package or a PPPoE plan.'));
    return content;
}
