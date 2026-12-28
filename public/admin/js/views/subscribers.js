import { $ } from '../core/state.js';
import { api } from '../core/api.js';
import { accessLabel, badge, button, date, el, field, getLoader, money, panel, pager, reason, routerJob, table } from '../core/dom.js';
import { archivedToggle, archiveRecord, modal, notice, restoreRecord } from '../core/forms.js';
import { may } from '../core/permissions.js';
import { state } from '../core/state.js';
import { formatPlanDuration, planTypeOf } from './plans.js';

export function editSubscriber(row, refresh) {
    modal('Edit subscriber contact', 'Contact edits are audited. The customer reference appears on invoices, so change it only after updating your own records.', [
        field('display_name', 'Full name', 'text', { value: row.display_name || '', maxLength: 200 }),
        field('external_reference', 'Customer reference', 'text', { value: row.external_reference || '', maxLength: 100 }),
        field('phone', 'Kenyan phone number', 'tel', { value: row.phone || '' }),
        field('email', 'Email', 'email', { required: false, value: row.email || '' }),
        field('address_line1', 'Address line 1', 'text', { required: false, value: row.address_line1 || '', maxLength: 200 }),
        field('address_line2', 'Address line 2', 'text', { required: false, value: row.address_line2 || '', maxLength: 200 }),
        field('city', 'Town / city', 'text', { required: false, value: row.city || '', maxLength: 100 }),
        field('county', 'County', 'text', { required: false, value: row.county || '', maxLength: 100 }),
        field('postal_code', 'Postal code', 'text', { required: false, value: row.postal_code || '', maxLength: 20 }),
        field('status', 'Customer status', 'select', { value: row.status || 'ACTIVE', options: [['ACTIVE', 'Active'], ['INACTIVE', 'Inactive'], ['EXPIRED', 'Expired']] }),
        field('join_date', 'Join date', 'date', { required: false, value: date(row.join_date) === '-' ? '' : date(row.join_date) }),
        reason(),
    ], d => api('/subscribers/' + row.id, 'PATCH', { ...d, email: d.email || null }), 'Save contact',
    refresh ? async () => { await refresh(); return 'Subscriber updated.'; } : undefined);
}

export function editService(customer, service, plans, refresh) {
    const available = plans.filter(p => (planTypeOf(p) === service.access_type) && (p.is_active || p.id === service.plan_id));
    modal('Edit service', 'Changing the plan updates the expected PPPoE rate for future provisioning. Issued invoices keep the amounts captured when they were issued. The service reference can be corrected without changing its permanent PayBill account.', [
        field('service_reference', 'Service reference', 'text', { value: service.service_reference || '', maxLength: 100 }),
        field('plan_id', 'Service plan', 'select', { value: String(service.plan_id), options: available.map(p => [p.id, p.plan_name + (p.is_active ? '' : ' (inactive)')]) }),
        field('ip_address', 'Assigned IP address (IPv4 or IPv6)', 'text', { required: false, value: service.ip_address || '', maxLength: 45 }),
        field('expire_date', 'Connection expiry date', 'date', { required: false, value: service.expire_date ? date(service.expire_date) : '' }),
        reason(),
    ], d => api('/services/' + service.id, 'PATCH', { ...d, plan_id: Number(d.plan_id) }), 'Save service', async () => {
        await refresh();
        return 'Service updated.';
    });
}

export async function createSubscriber(accessType = 'PPPOE') {
    try {
        const [planData, routerData] = await Promise.all([api('/plans'), api('/routers')]);
        const active = planData.plans.filter(p => p.is_active && planTypeOf(p) === accessType);
        if (!active.length) return notice('Create an active ' + (accessType === 'PPPOE' ? 'PPPoE plan' : 'Hotspot package') + ' first.', true);
        const routers = routerData.routers;
        modal(accessType === 'PPPOE' ? 'Onboard PPPoE subscriber' : 'Add Hotspot subscriber', accessType === 'PPPOE'
            ? 'Creates the customer, their PPPoE plan, permanent PayBill account (also the PPPoE username), first invoice and optional router activation in one step. Router changes are queued separately. Automatic renewal requires the restricted renewal profile on the router.'
            : 'Creates the customer and a Hotspot service on a voucher package. Voucher credentials are issued through the subscriber portal after payment.', [
            field('external_reference', 'Customer reference', 'text', { maxLength: 100 }),
            field('display_name', 'Full name', 'text', { maxLength: 200 }),
            field('phone', 'Kenyan phone number', 'tel'),
            field('email', 'Email', 'email', { required: false }),
            field('address_line1', 'Address line 1', 'text', { required: false, maxLength: 200 }),
            field('address_line2', 'Address line 2', 'text', { required: false, maxLength: 200 }),
            field('city', 'Town / city', 'text', { required: false, maxLength: 100 }),
            field('county', 'County', 'text', { required: false, maxLength: 100 }),
            field('postal_code', 'Postal code', 'text', { required: false, maxLength: 20 }),
            field('status', 'Customer status', 'select', { value: 'ACTIVE', options: [['ACTIVE', 'Active'], ['INACTIVE', 'Inactive'], ['EXPIRED', 'Expired']] }),
            field('join_date', 'Join date', 'date', { required: false, value: new Date().toISOString().slice(0, 10) }),
            field('plan_id', accessType === 'PPPOE' ? 'PPPoE plan' : 'Hotspot package', 'select', { options: active.map(p => [p.id, p.plan_name + ' — KES ' + p.price_kes + ' · ' + formatPlanDuration(p)]) }),
            field('access_type', 'Access type', 'select', { value: accessType, options: [[accessType, accessType === 'PPPOE' ? 'PPPoE' : 'Hotspot']] }),
            field('service_reference', 'Service reference (optional)', 'text', { required: false, maxLength: 100, placeholder: 'Generated when blank' }),
            field('nas_id', 'Router (optional)', 'select', { required: false, options: [['', 'Configure router later'], ...routers.map(r => [r.id, r.name])], when: { field: 'access_type', equals: 'PPPOE' } }),
            field('password', 'PPPoE password (required when a router is selected)', 'password', { required: false, maxLength: 128, autocomplete: 'new-password', when: { field: 'access_type', equals: 'PPPOE' } }),
            field('profile_name', 'RouterOS PPP profile (optional)', 'text', { required: false, maxLength: 100, placeholder: 'Defaults to the plan name', when: { field: 'access_type', equals: 'PPPOE' } }),
            field('auth_mode', 'Authentication mode', 'select', { value: 'LOCAL', options: [['LOCAL', 'Router local PPP secret'], ['RADIUS', 'RADIUS bridge']], when: { field: 'access_type', equals: 'PPPOE' } }),
            field('billing_enabled', 'Automatic renewal', 'select', { value: 'false', options: [['false', 'Invoice only — enable after router review'], ['true', 'Enabled — restrict when unpaid, reconnect when paid']], when: { field: 'access_type', equals: 'PPPOE' } }),
            field('depletion_action', 'When unpaid', 'select', { value: 'RESTRICT', options: [['RESTRICT', 'Restrict to the renewal portal (recommended)'], ['DISCONNECT', 'Fully disconnect the PPPoE login']], when: { field: 'access_type', equals: 'PPPOE' } }),
            field('connect_now', 'Connect on create', 'select', { value: 'false', options: [['false', 'Leave disconnected until a worker runs'], ['true', 'Queue activation now (requires a router and password)']], when: { field: 'access_type', equals: 'PPPOE' } }),
            field('cycle_days', 'Billing period in days', 'number', { value: active[0]?.billing_cycle_days || 30, min: 1, max: 366, step: 1, when: { field: 'access_type', equals: 'PPPOE' } }),
            field('tax_bps', 'Approved tax rate in basis points', 'number', { value: 0, min: 0, max: 10000, step: 1, when: { field: 'access_type', equals: 'PPPOE' } }),
            field('restricted_profile', 'Restricted renewal PPP profile', 'text', { value: 'billing-renewal', maxLength: 100, when: { field: 'access_type', equals: 'PPPOE' } }),
            field('restricted_rate', 'Restricted upload / download rate', 'text', { value: '128k/128k', pattern: '[0-9]+[kKmMgG]?/[0-9]+[kKmMgG]?', when: { field: 'access_type', equals: 'PPPOE' } }),
            field('network_reviewed', 'Restricted profile and firewall reviewed', 'select', { value: 'false', options: [['false', 'Not yet — keep automatic renewal off'], ['true', 'Reviewed: only renewal access is permitted']], when: { field: 'access_type', equals: 'PPPOE' } })
        ], d => {
            const body = { ...d, email: d.email || null, plan_id: Number(d.plan_id) };
            if (!d.service_reference) delete body.service_reference;
            if (d.access_type === 'PPPOE' && d.connect_now === 'true' && !d.nas_id) throw new Error('Select a router and enter the PPPoE password before connecting on create.');
            if (d.access_type === 'PPPOE' && d.nas_id) {
                if (!d.password) throw new Error('Enter the subscriber PPPoE password.');
                if (d.billing_enabled === 'true' && d.network_reviewed !== 'true') throw new Error('Confirm the restricted renewal profile and firewall are configured before enabling automatic renewal.');
                body.nas_id = d.nas_id; body.password = d.password; body.auth_mode = d.auth_mode;
                if (d.profile_name) body.profile_name = d.profile_name;
                body.billing_enabled = d.billing_enabled === 'true';
                body.cycle_days = Number(d.cycle_days); body.tax_bps = Number(d.tax_bps);
                body.restricted_profile = d.restricted_profile; body.restricted_rate = d.restricted_rate;
                body.depletion_action = d.depletion_action === 'DISCONNECT' ? 'DISCONNECT' : 'RESTRICT';
                body.network_reviewed = d.network_reviewed === 'true';
                body.connect_now = d.connect_now === 'true';
            } else {
                delete body.nas_id; delete body.password; delete body.profile_name; delete body.auth_mode;
                delete body.billing_enabled; delete body.cycle_days; delete body.tax_bps;
                delete body.restricted_profile; delete body.restricted_rate; delete body.network_reviewed;
                delete body.depletion_action; delete body.connect_now;
            }
            return api('/subscribers', 'POST', body);
        }, 'Create subscriber', async result => {
            if (result.service) {
                await subscriberDetail(result.subscriber);
                const account = 'PayBill account / PPPoE username: ' + result.service.billing_account + '.';
                const created = result.invoice
                    ? 'Subscriber created. ' + account + ' First invoice: ' + money(result.invoice.total_minor) + '.'
                    : 'Subscriber created. ' + account;
                return result.job
                    ? created + ' Router job queued (' + result.job.operation + '); refresh the service to see the result.'
                    : created;
            }
            return 'Subscriber created.';
        });
    } catch (err) { notice(err.message, true); }
}

export async function serviceDetail(customer, service) {
    try {
        const selectedEpoch = state.epoch;
        const [data, routers, billing, plans, vouchers] = await Promise.all([
            api('/services/' + service.id + '/network'), api('/routers'),
            api('/services/' + service.id + '/billing-policy'), api('/plans'),
            api('/services/' + service.id + '/vouchers'),
        ]);
        if (selectedEpoch !== state.epoch || !state.token) return;
        const n = data.network;
        const p = panel(service.service_reference, 'Status: ' + n.status + ' · ' + service.access_type + (service.archived_at ? ' · Archived' : ''), button('Refresh service', () => serviceDetail(customer, service), true));
        const actions = el('div', undefined, 'actions');
        if (service.archived_at) {
            p.append(el('p', 'This service is archived. Invoices, receipts and network history are retained. Restore it before editing the plan, billing policy or PPPoE configuration.', 'muted'));
            actions.append(button('Restore service', () => restoreRecord('Restore service', 'Restoring returns the service to normal lists. Automatic billing stays disabled until you enable it again.', '/services/' + service.id + '/restore', () => subscriberDetail(customer), 'Service restored.'), true));
        } else {
            actions.append(button('Edit service', () => editService(customer, service, plans.plans, () => serviceDetail(customer, service)), true),
                button('Archive / remove service', () => archiveRecord('Archive or remove service', 'A draft service with no invoices, vouchers, messages, router jobs or RADIUS history is physically deleted. Otherwise it is archived and automatic billing is disabled. Restricted or disconnected services must first be restored to paid access or manually suspended. Type the service reference or permanent account exactly to confirm.', '/services/' + service.id, service.service_reference, result => result.deleted ? 'Service deleted.' : 'Service archived and automatic billing disabled.', () => subscriberDetail(customer)), true));
        }
        p.append(el('p', 'Permanent billing account: ' + service.billing_account));
        p.append(el('p', 'Plan: ' + service.plan_name + ' · Amount due: ' + money(service.outstanding_minor) + ' · Paid until: ' + (service.covered_until ? date(service.covered_until) : 'Not paid')));
        const lastJob = (data.jobs || [])[0];
        p.append(el('p', 'Live access: ' + accessLabel({ ...n, last_job_status: lastJob?.status, last_job_operation: lastJob?.operation, last_job_error: lastJob?.last_error }) + ' · Last router job: ' + routerJob({ last_job_status: lastJob?.status, last_job_operation: lastJob?.operation, last_job_error: lastJob?.last_error })));
        if (service.access_type === 'PPPOE') {
            if (n.nas_id) actions.append(button('Renewal & expiry settings', () => {
                const b = billing.policy || {};
                modal('Automatic PPPoE billing', 'Creates prepaid invoices in calendar-day periods. After the paid period ends, a worker either restricts the login to your renewal profile or disables it completely. Restriction requires address-list=billing-renewal and firewall rules that permit only DNS and this billing portal. A full disconnect removes access to the renewal portal as well. Saving is not a network test.', [
                    field('enabled', 'Automatic billing', 'select', { value: String(b.enabled ?? false), options: [['false', 'Disabled'], ['true', 'Enabled']] }),
                    field('cycle_days', 'Days per billing period', 'number', { value: b.cycle_days || 30, min: 1, max: 366, step: 1 }),
                    field('tax_bps', 'Approved tax rate in basis points', 'number', { value: b.tax_bps ?? 0, min: 0, max: 10000, step: 1 }),
                    field('restricted_profile', 'Restricted RouterOS PPP profile', 'text', { value: b.restricted_profile || '' }),
                    field('restricted_rate', 'Restricted upload / download rate', 'text', { value: b.restricted_rate || '128k/128k', pattern: '[0-9]+[kKmMgG]?/[0-9]+[kKmMgG]?' }),
                    field('depletion_action', 'When the paid period ends', 'select', { value: b.depletion_action || 'RESTRICT', options: [['RESTRICT', 'Restrict to the renewal portal (recommended)'], ['DISCONNECT', 'Fully disconnect the PPPoE login']] }),
                    field('network_reviewed', 'I configured and reviewed the restricted pool/firewall', 'select', { options: [['false', 'Select after reviewing the router configuration'], ['true', 'Reviewed: only renewal access is permitted']] }),
                    reason(),
                ], d => api('/services/' + service.id + '/billing-policy', 'PUT', { ...d, enabled: d.enabled === 'true', cycle_days: Number(d.cycle_days), tax_bps: Number(d.tax_bps), network_reviewed: d.network_reviewed === 'true' }), 'Save billing policy', () => serviceDetail(customer, service));
            }, true));
            if (!n.nas_id && n.status === 'DRAFT') actions.append(button('Configure PPPoE', () => {
                if (!routers.routers.length) return notice('Add a router under Routers & network first.', true);
                modal('Configure PPPoE', 'Use an existing RouterOS PPP profile whose rate matches this plan. The username defaults to the permanent PayBill account. RADIUS mode also requires a deployed bridge and a bound NAS.', [
                    field('nas_id', 'Router', 'select', { options: routers.routers.map(r => [r.id, r.name]) }),
                    field('username', 'Subscriber PPPoE username (defaults to PayBill account)', 'text', { value: service.billing_account, maxLength: 64, pattern: '[a-zA-Z0-9_.@-]+' }),
                    field('password', 'Subscriber PPPoE password', 'password', { autocomplete: 'new-password' }),
                    field('profile_name', 'Existing RouterOS PPP profile'),
                    field('auth_mode', 'Authentication mode', 'select', { options: [['LOCAL', 'Router local PPP secret'], ['RADIUS', 'RADIUS bridge']] }),
                    reason(),
                ], d => api('/services/' + service.id + '/network', 'POST', d), 'Save configuration', () => serviceDetail(customer, service));
            }));
            if (n.nas_id) {
                p.append(el('p', 'Username: ' + n.username + ' · Profile: ' + n.profile_name + ' · Authentication: ' + n.auth_mode + ' · Session limit: ' + n.max_sessions));
                if (!service.archived_at) actions.append(button('Edit PPPoE settings', () => modal('Edit PPPoE settings', 'Saved values are used by the next provisioning job and by RADIUS admission. Leave the password blank to keep the current one. The PPPoE username is permanent because it is the PayBill account.', [
                    field('profile_name', 'RouterOS PPP profile', 'text', { value: n.profile_name || '', maxLength: 100 }),
                    field('password', 'New subscriber password (blank keeps it)', 'password', { required: false, maxLength: 128, autocomplete: 'new-password' }),
                    field('max_sessions', 'Maximum concurrent sessions', 'number', { value: n.max_sessions || 1, min: 1, max: 16, step: 1 }),
                    reason(),
                ], d => {
                    const body = { profile_name: d.profile_name, max_sessions: Number(d.max_sessions), reason: d.reason };
                    if (d.password) body.password = d.password;
                    return api('/services/' + service.id + '/network', 'PATCH', body);
                }, 'Save settings', () => serviceDetail(customer, service)), true));
                actions.append(button('Reset PPPoE configuration', () => archiveRecord('Reset PPPoE configuration', 'Only a draft service with automatic billing disabled and no pending router job can be reset. This removes the PPPoE profile, password and session limit only; billing policies, invoices and receipts are not touched. Type the service reference or PPPoE username exactly to confirm.', '/services/' + service.id + '/network', n.username, () => 'PPPoE configuration reset.', () => serviceDetail(customer, service), 'DELETE', 'Reset configuration'), true));
                if (!service.archived_at) for (const action of ['ACTIVATE', 'SUSPEND']) if ((action === 'ACTIVATE' ? ['DRAFT', 'SUSPENDED', 'ERROR'] : ['ACTIVE', 'ERROR']).includes(n.status)) actions.append(button(action === 'ACTIVATE' ? 'Connect now' : 'Disconnect now', () => modal(action === 'ACTIVATE' ? 'Connect service' : 'Disconnect service', 'A worker applies this change to the router. Queued does not mean completed; refresh this service to inspect the job result. Connect clears only the manual hold. An administrative hold or an unpaid invoice stays in force, so a paid connection may still be restricted.', [reason()], d => api('/services/' + service.id + '/network-state', 'POST', { ...d, action }), 'Queue change', () => serviceDetail(customer, service)), true));
                if (billing.policy) actions.append(button(billing.policy.admin_disabled ? 'Clear admin hold' : 'Administrative hold', () => modal(billing.policy.admin_disabled ? 'Clear administrative hold' : 'Set administrative hold', 'This hold is separate from the manual suspend button and from an unpaid invoice. Clearing one does not clear the others. Subscriber network workers keep running.', [reason()], d => api('/services/' + service.id + '/restrictions', 'PUT', { code: 'ADMIN', enabled: !billing.policy.admin_disabled, reason: d.reason }), 'Save hold', () => serviceDetail(customer, service)), true));
                if (billing.policy && !service.archived_at) actions.append(button('Reset billing policy', () => modal('Reset billing policy', 'Only available while automatic billing is disabled, the service is paid or manually suspended, no manual or administrative hold is active and no router job is pending. This deletes only the billing policy; invoices, receipts and their allocations remain immutable.', [reason()], d => api('/services/' + service.id + '/billing-policy', 'DELETE', d), 'Reset policy', () => serviceDetail(customer, service)), true));
            }
        } else p.append(el('p', 'Hotspot purchases use the selected default router and issue vouchers through the payment worker. PPPoE controls do not apply to this service.'));
        p.append(actions, el('h3', 'Provisioning jobs (latest 50)'), table([['Operation', r => r.operation], ['Status', r => badge(r.status)], ['Attempts', r => r.attempts], ['Last error', r => r.last_error || '—']], data.jobs));
        if (n.auth_mode === 'RADIUS') {
            const sessions = await api('/services/' + service.id + '/sessions');
            if (selectedEpoch !== state.epoch || !state.token) return;
            if (!service.archived_at) actions.append(button('Concurrent login limit', () => modal('RADIUS session limit', 'This changes admission of future logins. It does not disconnect existing sessions.', [field('max_sessions', 'Maximum concurrent sessions', 'number', { value: n.max_sessions || 1, min: 1, max: 16, step: 1 }), reason()], d => api('/services/' + service.id + '/radius-policy', 'PUT', { ...d, max_sessions: Number(d.max_sessions) }), 'Save policy', () => serviceDetail(customer, service)), true));
            p.append(el('h3', 'RADIUS accounting sessions (latest 100)'), table([['Username', r => r.username], ['IP address', r => r.framed_ip || '—'], ['State', r => r.stopped_at ? 'Closed' : r.stale ? 'Stale — verify router' : 'Open'], ['Last event', r => r.last_event_at ? new Date(r.last_event_at).toLocaleString() : '—'], ['Bytes in / out', r => r.input_bytes + ' / ' + r.output_bytes]], sessions.sessions));
        }
        if (service.access_type === 'HOTSPOT') p.append(el('h3', 'Vouchers (latest 100)'), table([
            ['Username', r => r.username],
            ['Active', r => badge(r.is_active ? 'ACTIVE' : 'DISABLED')],
            ['Provisioned on router', r => r.router_provisioned ? 'Yes' : 'No'],
            ['Revoked', r => r.revoked_at ? date(r.revoked_at) : '—'],
            ['Reason', r => r.revoke_reason || '—'],
            ['Action', r => r.revoked_at ? el('span', 'Revoked', 'muted') : button('Revoke voucher', () => archiveRecord('Revoke voucher', 'Revocation disables the voucher and, when it was provisioned on the router, queues its removal. Payment and usage history are kept. Type the voucher username exactly to confirm.', '/vouchers/' + r.id + '/revoke', r.username, result => result.router_cleanup_queued ? 'Voucher revoked. Router cleanup was queued.' : 'Voucher revoked.', () => serviceDetail(customer, service), 'POST', 'Revoke voucher'), true)],
        ], vouchers.vouchers, 'No vouchers are linked to this service.'));
        $('content').replaceChildren(button('Back to subscriber', () => subscriberDetail(customer), true), p);
    } catch (err) { notice(err.message, true); }
}

export async function subscriberDetail(row) {
    try {
        const session = state.token, selectedEpoch = state.epoch;
        const data = await api('/subscribers/' + row.id), plans = await api('/plans');
        if (!state.token || state.token !== session || selectedEpoch !== state.epoch) return;
        const customer = data.subscriber;
        const header = el('div', undefined, 'actions');
        const addService = accessType => {
            const active = plans.plans.filter(p => p.is_active && planTypeOf(p) === accessType);
            if (!active.length) return notice('Create an active ' + (accessType === 'PPPOE' ? 'PPPoE plan' : 'Hotspot package') + ' first.', true);
            modal('Add ' + (accessType === 'PPPOE' ? 'PPPoE' : 'Hotspot') + ' service', 'New services begin as drafts. Network activation is a separate operation. The IP address and expiry date are connection details only; they do not change billing or issue an invoice.', [
                field('service_reference', 'Service reference'),
                field('access_type', 'Access type', 'select', { value: accessType, options: [[accessType, accessType === 'PPPOE' ? 'PPPoE' : 'Hotspot']] }),
                field('plan_id', accessType === 'PPPOE' ? 'PPPoE plan' : 'Hotspot package', 'select', { options: active.map(p => [p.id, p.plan_name + ' — KES ' + p.price_kes + ' · ' + formatPlanDuration(p)]) }),
                field('ip_address', 'Assigned IP address (optional)', 'text', { required: false, maxLength: 45 }),
                field('expire_date', 'Connection expiry date (optional)', 'date', { required: false }),
            ], d => api('/subscribers/' + row.id + '/services', 'POST', { ...d, plan_id: Number(d.plan_id) }));
        };
        if (customer.archived_at) {
            header.append(button('Restore subscriber', () => restoreRecord('Restore subscriber', 'Restoring returns the customer to normal lists. Their services stay archived until restored individually.', '/subscribers/' + customer.id + '/restore', () => subscriberDetail(customer), 'Subscriber restored.'), true));
        } else {
            header.append(button('Add PPPoE service', () => addService('PPPOE')),
                button('Add Hotspot service', () => addService('HOTSPOT'), true),
                button('Edit contact', () => editSubscriber(customer, () => subscriberDetail(customer)), true),
                button('Archive / remove', () => archiveRecord('Archive or remove subscriber', 'A subscriber is physically deleted only when they have no services, receipts or message history. Otherwise the record is archived and hidden from normal lists. Archive every service first. Type the customer reference or full name exactly to confirm.', '/subscribers/' + customer.id, customer.external_reference, result => result.deleted ? 'Subscriber deleted.' : 'Subscriber archived and hidden from normal lists.', getLoader()), true));
        }
        const address = [customer.address_line1, customer.address_line2, customer.city, customer.county, customer.postal_code].filter(Boolean).join(', ');
        const container = panel(customer.display_name, 'Customer reference: ' + customer.external_reference + ' · Status: ' + (customer.status || 'ACTIVE') + ' · Joined: ' + date(customer.join_date) + (customer.archived_at ? ' · Archived' : '') + (address ? ' · ' + address : ''), header);
        container.append(el('p', 'PayBill accounts are permanent. For PPPoE services the account number is also the PPPoE username. Amount due is the sum of outstanding invoices; paid until is the end of the latest fully paid period. Live access reflects the last router outcome, not just the intended state.', 'muted'));
        container.append(table([
            ['Service', r => r.service_reference],
            ['Plan', r => r.plan_name + ' · ' + money(Math.round(Number(r.price_kes) * 100))],
            ['Access', r => r.access_type],
            ['PPPoE user', r => r.pppoe_username || '—'],
            ['Status', r => {
                const wrap = el('div', undefined, 'actions');
                wrap.append(badge(r.status));
                if (r.archived_at) wrap.append(badge('ARCHIVED'));
                return wrap;
            }],
            ['Live access', r => accessLabel(r)],
            ['Last router job', r => routerJob(r)],
            ['Amount due', r => money(r.outstanding_minor)],
            ['Paid until', r => r.covered_until ? date(r.covered_until) : 'Not paid'],
            ['Automatic renewal', r => r.auto_billing ? 'Enabled' : 'Off'],
            ['PayBill account', r => r.billing_account],
            ['Manage', r => button('Manage service', () => serviceDetail(customer, r), true)],
        ], data.services, 'No services yet. Add a service to begin billing.'));
        $('content').replaceChildren(button('Back to subscribers', () => getLoader()(), true), container);
    } catch (err) { notice(err.message, true); }
}

export async function subscribersContent() {
    const data = await api('/subscribers?limit=50&offset=' + state.offset + (state.showArchived.subscribers ? '&include_archived=true' : ''));
    const actions = el('div', undefined, 'actions');
    if (may('subscribers.write')) actions.append(button('Onboard PPPoE subscriber', () => createSubscriber('PPPOE')), button('Add Hotspot subscriber', () => createSubscriber('HOTSPOT'), true));
    actions.append(archivedToggle('subscribers', getLoader()));
    const content = panel('Customer directory', 'Select a subscriber to see their service records. Archived customers retain their financial and message history.', actions);
    content.append(table([
        ['Reference', r => r.external_reference],
        ['Name', r => r.display_name],
        ['Phone', r => r.phone],
        ['Email', r => r.email || '-'],
        ['Status', r => r.archived_at ? badge('ARCHIVED') : badge('ACTIVE')],
        ['Actions', r => {
            const a = el('div', undefined, 'actions');
            a.append(button('Open', () => subscriberDetail(r), true));
            if (may('subscribers.write')) {
                if (r.archived_at) a.append(button('Restore', () => restoreRecord('Restore subscriber', 'Restoring returns the customer to normal lists. Their services stay archived until restored individually.', '/subscribers/' + r.id + '/restore', getLoader(), 'Subscriber restored.'), true));
                else {
                    a.append(button('Edit', () => editSubscriber(r), true),
                        button('Archive / remove', () => archiveRecord('Archive or remove subscriber', 'A subscriber is physically deleted only when they have no services, receipts or message history. Otherwise the record is archived. Archive every service first. Type the customer reference or full name exactly to confirm.', '/subscribers/' + r.id, r.external_reference, result => result.deleted ? 'Subscriber deleted.' : 'Subscriber archived and hidden from normal lists.', getLoader()), true));
                }
            }
            return a;
        }],
    ], data.subscribers, 'No subscribers yet. Add your first customer.'), pager(data.subscribers.length));
    return content;
}
