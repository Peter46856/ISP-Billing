/* eslint-env browser */
'use strict';
(() => {
    const $ = id => document.getElementById(id);
    const platformMode = window.location.pathname.startsWith('/platform');
    let token = '', view = 'overview', epoch = 0, offset = 0, subscriberId = '', selectedTenantId = '';
    let reportFrom = '', reportTo = '', expenseFrom = '', expenseTo = '';
    let sessionRole = '', sessionPermissions = [], sessionCapabilities = [];
    let noAccess = false;
    let saving = false;
    let arrayFields = new Set();
    const showArchived = { subscribers: false, plans: false, routers: false, cpe: false };
    const invitationLinks = new Map();
    const titles = { overview: platformMode ? 'Platform overview' : 'Operations overview', tenants: 'ISP tenants', 'network-visibility': 'Network visibility', users: 'Administrator accounts', packages: 'Software packages', 'platform-billing': 'ISP billing', notifications: 'Notifications', collection: 'M-Pesa collection', acs: 'CPE, TR-069 & ACS', subscribers: 'Subscribers', 'support-tickets': 'Support tickets', plans: 'Service plans', billing: 'Invoices & receipts', 'customer-balances': 'Customer balances', expenses: 'Expenses & P&L', transactions: 'Payments', reports: 'Reports & exports', staff: 'Staff & permissions', network: 'Routers & network', 'traffic-logs': 'Traffic log', gateways: 'Payment settings', paybill: 'PayBill receipts', subscription: 'Software subscription', cpe: 'CPE management', fraud: 'Fraud review', exceptions: 'Payment exceptions' };
    const el = (tag, text, cls) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (cls) node.className = cls; return node; };
    const money = value => {
        const n = BigInt(value || '0');
        return 'KES ' + (n / 100n).toLocaleString('en-KE') + '.' + (n % 100n).toString().padStart(2, '0');
    };
    const date = value => value ? String(value).slice(0, 10) : '-';
    function badge(value) { return el('span', String(value), 'badge' + (/FAILED|ERROR|REVIEW|REVERSED/.test(value) ? ' bad' : /PENDING|DRAFT|PARTIAL|SUSPENDED|UNPAID/.test(value) ? ' warn' : '')); }
    function initials(name) {
        const clean = String(name || '').trim();
        if (!clean) return 'HB';
        const parts = clean.split(/[^a-zA-Z0-9]+/).filter(Boolean);
        if (!parts.length) return 'HB';
        if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
        return (parts[0][0] + parts[1][0]).toUpperCase();
    }
    function accessLabel(r) {
        if (r.last_job_status === 'PENDING' || /PROVISIONING|SUSPEND_PENDING/.test(r.status || '')) return 'Change queued';
        if (r.last_job_status === 'FAILED' || r.status === 'ERROR') return 'Router error';
        if (r.admin_disabled) return 'Admin hold';
        if (r.manual_hold) return 'Manual hold';
        if (r.access_mode === 'PAID') return 'Paid';
        if (r.access_mode === 'RESTRICTED') return 'Restricted';
        if (r.access_mode === 'DISCONNECTED') return 'Disconnected (unpaid)';
        if (r.status === 'SUSPENDED') return 'Disconnected';
        return r.status === 'ACTIVE' ? 'Active' : 'Not connected';
    }
    function routerJob(r) {
        if (!r.last_job_status) return 'None';
        return (r.last_job_operation || 'JOB') + ' · ' + r.last_job_status + (r.last_job_error ? ' — ' + String(r.last_job_error).slice(0, 90) : '');
    }
    function button(label, fn, secondary = false) { const b = el('button', label, secondary ? 'secondary' : ''); b.type = 'button'; b.addEventListener('click', fn); return b; }
    function notice(message, error = false) { $('notice').textContent = message; $('notice').className = error ? 'error' : ''; $('notice').hidden = !message; }
    function logout(message = '') {
        token = ''; invitationLinks.clear(); $('invitation-dialog').close(); $('invitation-link').value=''; epoch++; subscriberId = '';
        sessionRole = ''; sessionPermissions = []; sessionCapabilities = []; noAccess = false; applyNavPermissions();
        $('workspace').hidden = true; $('login-screen').hidden = false;
        $('login-error').textContent = message; $('content').replaceChildren(); $('form-dialog').close(); $('fields').replaceChildren(); $('login-form').reset();
        $('user-name').textContent = ''; $('user-role').textContent = platformMode ? 'Platform owner' : 'ISP administrator'; $('user-initials').textContent = 'HB'; $('last-updated').textContent = ''; document.body.classList.remove('nav-open');
        document.querySelectorAll('a[href^="/login.html"]').forEach(a => { a.href = '/login.html'; });
        $('login-form').elements.username.focus();
    }
    async function api(route, method = 'GET', body) {
        const issuedToken = token;
        const response = await fetch((platformMode ? '/api/platform' : '/api/admin') + route, { method, headers: { ...(issuedToken ? { Authorization: 'Bearer ' + issuedToken } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), cache: 'no-store', credentials: 'omit' });
        let data; try { data = await response.json(); } catch (_err) { throw new Error('The server returned an unexpected response.'); }
        if (issuedToken && issuedToken !== token) throw new Error('Session changed. Sign in again.');
        if (response.status === 401 && issuedToken) logout('Your session ended. Please sign in again.');
        if (!response.ok) throw new Error(data.error || 'Request failed (' + response.status + ').');
        return data;
    }
    async function download(route, filename) {
        const issuedToken = token;
        const response = await fetch((platformMode ? '/api/platform' : '/api/admin') + route, { headers: issuedToken ? { Authorization: 'Bearer ' + issuedToken } : {}, cache: 'no-store', credentials: 'omit' });
        if (response.status === 401 && issuedToken) { logout('Your session ended. Please sign in again.'); throw new Error('Session ended.'); }
        if (!response.ok) {
            let message = 'Download failed (' + response.status + ').';
            try { message = (await response.json()).error || message; } catch (_err) { /* non-JSON error body */ }
            throw new Error(message);
        }
        if (issuedToken && issuedToken !== token) throw new Error('Session changed. Sign in again.');
        const url = URL.createObjectURL(await response.blob());
        const link = el('a'); link.href = url; link.download = filename;
        document.body.append(link); link.click(); link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    async function downloadRouterScript(router) {
        try {
            notice('Preparing the router setup script…');
            const name = 'hotspot-billing-' + String(router.name || 'router').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) + '.rsc';
            await download('/routers/' + encodeURIComponent(router.id) + '/setup.rsc', name);
            notice('Setup script downloaded. Review it, replace the API password/source/portal placeholders, then import it. The saved router password is never included.');
        } catch (err) { notice(err.message, true); }
    }
    function table(columns, rows, empty = 'No records yet.') {
        const wrap = el('div', undefined, 'table-wrap'), t = el('table'), head = el('thead'), tr = el('tr');
        columns.forEach(c => { const th = el('th', c[0]); th.scope = 'col'; tr.append(th); }); head.append(tr); t.append(head);
        const body = el('tbody');
        if (!rows.length) { const td = el('td', empty, 'empty'); td.colSpan = columns.length; const r = el('tr'); r.append(td); body.append(r); }
        rows.forEach(row => { const r = el('tr'); columns.forEach(c => { const td = el('td'), value = c[1](row); td.dataset.label = String(c[0]); td.append(value instanceof Node ? value : document.createTextNode(String(value ?? '-'))); r.append(td); }); body.append(r); });
        t.append(body); wrap.append(t); return wrap;
    }
    function panel(title, description, action) { const p = el('section', undefined, 'panel'), h = el('div', undefined, 'section-head'), left = el('div'); left.append(el('h2', title)); if (description) left.append(el('p', description)); h.append(left); if (action) h.append(action); p.append(h); return p; }
    function pager(count) { const p = el('div', undefined, 'pager'), prev = button('Previous', () => { offset = Math.max(0, offset - 50); load(); }, true), next = button('Next', () => { offset += 50; load(); }, true); prev.disabled = offset === 0; next.disabled = count < 50; p.append(prev, el('span', 'From record ' + (offset + 1)), next); return p; }
    function field(name, label, type = 'text', options = {}) { return { name, label, type, ...options }; }
    function showInvitation(result) {
        invitationLinks.set(result.invitation_id,result);
        $('invitation-link').value=window.location.origin+'/activate/#'+result.invitation_token;
        $('invitation-expiry').textContent='Expires: '+new Date(result.expires_at).toLocaleString();
        $('copy-status').textContent=''; $('invitation-dialog').showModal(); $('invitation-link').focus(); $('invitation-link').select();
    }
    function readForm(form) {
        const data = {};
        for (const [key, value] of new FormData(form)) {
            if (key in data) { if (!Array.isArray(data[key])) data[key] = [data[key]]; data[key].push(value); }
            else data[key] = value;
        }
        arrayFields.forEach(name => { if (!Array.isArray(data[name])) data[name] = data[name] === undefined ? [] : [data[name]]; });
        return data;
    }
    const viewPermission = {
        subscribers: 'subscribers.read', 'support-tickets': 'subscribers.read', plans: 'plans.read',
        billing: 'billing.read', 'customer-balances': 'billing.read', expenses: 'billing.read',
        transactions: 'payments.read', reports: 'reports.read', paybill: 'payments.read',
        exceptions: 'payments.read', fraud: 'network.read', network: 'network.read',
        'traffic-logs': 'network.read', cpe: 'cpe.read', gateways: 'settings.read', subscription: 'billing.read',
    };
    function applyNavPermissions() {
        document.querySelectorAll('[data-view]').forEach(buttonEl => {
            const target = buttonEl.dataset.view;
            if (platformMode || sessionRole !== 'ISP_STAFF') { buttonEl.hidden = false; return; }
            if (target === 'staff') { buttonEl.hidden = true; return; }
            if (target === 'overview') {
                buttonEl.hidden = !['subscribers.read', 'plans.read', 'payments.read'].every(permission => sessionPermissions.includes(permission));
                return;
            }
            const required = viewPermission[target];
            buttonEl.hidden = !!required && !sessionPermissions.includes(required);
        });
    }
    function modal(title, help, fields, submit, saveLabel = 'Save', afterSave) {
        $('form-title').textContent = title; $('form-help').textContent = help; $('fields').replaceChildren(); $('form-error').textContent = ''; $('save').textContent = saveLabel;
        arrayFields = new Set();
        const labels = [];
        fields.forEach(f => {
            if (f.type === 'checkboxes') {
                arrayFields.add(f.name);
                const group = el('fieldset'), legend = el('legend', f.label); group.append(legend);
                (f.options || []).forEach(([value, text]) => {
                    const optionLabel = el('label'), checkbox = el('input');
                    checkbox.type = 'checkbox'; checkbox.name = f.name; checkbox.value = value;
                    if (Array.isArray(f.value) && f.value.includes(value)) checkbox.checked = true;
                    optionLabel.append(checkbox, document.createTextNode(' ' + text)); group.append(optionLabel);
                });
                labels.push(group); $('fields').append(group); return;
            }
            const label = el('label', f.label); const input = el(f.type === 'select' ? 'select' : f.type === 'textarea' ? 'textarea' : 'input');
            input.id = 'field-' + f.name; label.htmlFor = input.id; input.name = f.name; input.required = f.required !== false;
            if (input.tagName === 'INPUT') input.type = f.type;
            if (f.options) f.options.forEach(([value, text]) => { const o = el('option', text); o.value = value; input.append(o); });
            ['min', 'max', 'step', 'maxLength', 'minLength', 'pattern', 'placeholder', 'autocomplete', 'readOnly'].forEach(attr => { if (f[attr] !== undefined) input[attr] = f[attr]; });
            if (f.value !== undefined) input.value = f.value;
            if (f.when) { label.dataset.whenField = f.when.field; label.dataset.whenValue = String(f.when.equals); }
            label.append(input); labels.push(label); $('fields').append(label);
        });
        function applyConditions() {
            labels.forEach(label => {
                if (!label.dataset.whenField) return;
                const control = $('field-' + label.dataset.whenField);
                const visible = !control || control.value === label.dataset.whenValue;
                label.hidden = !visible;
                const input = label.querySelector('input, select, textarea');
                if (input) input.disabled = !visible;
            });
        }
        $('fields').onchange = applyConditions; $('fields').oninput = applyConditions; applyConditions();
        $('action-form').onsubmit = async event => {
            event.preventDefault(); if (saving) return;
            saving = true; $('save').disabled = true; $('close-dialog').disabled = true; $('form-error').textContent = '';
            try {
                const result = await submit(readForm($('action-form')));
                if (result?.invitation_token) invitationLinks.set(result.invitation_id,result);
                if (token) {
                    $('form-dialog').close();
                    const message = afterSave ? await afterSave(result) : await load();
                    if (!token) return;
                    notice(typeof message === 'string' ? message : 'Saved successfully.');
                    if (result?.invitation_token) showInvitation(result);
                }
            } catch (err) { $('form-error').textContent = err.message + ' If the result is uncertain, retry this same form before starting another operation.'; }
            finally { saving = false; $('save').disabled = false; $('close-dialog').disabled = false; }
        };
        $('form-dialog').showModal();
    }
    const reason = () => field('reason', 'Reason / ownership verification', 'textarea', { maxLength: 1000, minLength: 10 });
    const amount = () => field('amount_minor', 'Amount in KES minor units (10000 = KES 100.00)', 'text', { pattern: '[1-9][0-9]{0,11}', maxLength: 12, placeholder: '10000' });
    function archivedToggle(key, refresh) {
        return button(showArchived[key] ? 'Hide archived' : 'Show archived', () => { showArchived[key] = !showArchived[key]; refresh(); }, true);
    }
    // Every destructive action needs an audit reason plus the record reference
    // typed exactly. The server validates both again; this only prevents
    // accidental clicks.
    function archiveRecord(title, help, route, reference, success, refresh, method = 'DELETE', saveLabel = 'Remove', confirmPrompt) {
        modal(title, help, [
            field('confirm', confirmPrompt || 'Type "' + reference + '" exactly to confirm', 'text', { autocomplete: 'off' }),
            reason(),
        ], d => api(route, method, d), saveLabel, async result => {
            await (refresh || load)();
            if (!token) return '';
            return success(result);
        });
    }
    function restoreRecord(title, help, route, refresh, success = 'Record restored.') {
        modal(title, help, [reason()], d => api(route, 'POST', d), 'Restore', async result => {
            await (refresh || load)();
            if (!token) return '';
            return typeof success === 'function' ? success(result) : success;
        });
    }
    function editSubscriber(row, refresh) {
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
    function editService(customer, service, plans, refresh) {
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
    async function createSubscriber(accessType = 'PPPOE') {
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
    const planTypeOf = plan => plan.plan_type || 'HOTSPOT';
    const durationUnits = [['minutes', 'Minutes'], ['hours', 'Hours']];
    const cycleUnits = [['days', 'Days'], ['months', 'Months (30 days)']];
    const formatPlanDuration = plan => {
        if (planTypeOf(plan) === 'PPPOE') return plan.billing_cycle_days ? plan.billing_cycle_days + ' days' : '—';
        const mins = Number(plan.session_duration_mins);
        if (!mins) return '—';
        if (mins < 60) return mins + ' min';
        if (mins < 1440 && mins % 60 === 0) return (mins / 60) + (mins === 60 ? ' hour' : ' hours');
        const days = Math.round(mins / 1440);
        return days + (days === 1 ? ' day' : ' days');
    };
    const formatDataCap = bytes => {
        if (bytes === null || bytes === undefined || bytes === '') return 'Unlimited';
        const mb = Number(bytes) / (1024 * 1024);
        return mb >= 1024 ? (mb / 1024).toFixed(mb % 1024 ? 1 : 0) + ' GB' : mb.toFixed(mb % 1 ? 1 : 0) + ' MB';
    };
    function createPlan(planType = 'HOTSPOT') {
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
    function editPlan(row) {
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
    function packageForm(row) { modal(row ? 'Edit software package' : 'Create software package', 'Amounts are in minor units: 10000 means KES 100.00. An ISP is charged the base fee plus the active Hotspot and PPPoE client counts captured when its invoice is issued.', [field('name','Package name','text',{value:row?.name||'',maxLength:100}),field('monthly_base_minor','Monthly base fee','number',{value:row?.monthly_base_minor||0,min:0,step:1}),field('hotspot_client_minor','Per active Hotspot client','number',{value:row?.hotspot_client_minor||0,min:0,step:1}),field('pppoe_client_minor','Per active PPPoE client','number',{value:row?.pppoe_client_minor||0,min:0,step:1}),field('grace_days','Grace days','number',{value:row?.grace_days??7,min:0,max:90,step:1}),field('is_active','Available for assignment','select',{options:[['true','Active'],['false','Inactive']]})],d=>api('/subscription-packages'+(row?'/'+row.id:''),row?'PATCH':'POST',{...d,monthly_base_minor:Number(d.monthly_base_minor),hotspot_client_minor:Number(d.hotspot_client_minor),pppoe_client_minor:Number(d.pppoe_client_minor),grace_days:Number(d.grace_days),is_active:d.is_active==='true'})); }
    async function mapCpe(tenant) { try { const data=await api('/tenants/'+tenant.id+'/cpe-services'); if(!data.services.length)return notice('This ISP has no active PPPoE services to map to a CPE.',true); modal('Map CPE for '+tenant.name,'The platform verifies the device in GenieACS before creating the CPE inventory record and its TR-069/ACS binding. A CPE can belong to only one active ISP service.',[field('service_id','PPPoE service','select',{options:data.services.map(s=>[s.id,[s.service_reference,s.billing_account,s.display_name].filter(Boolean).join(' — ')])}),field('acs_device_id','GenieACS device ID','text',{maxLength:512,placeholder:'e.g. OUI-ProductClass-Serial'}),field('label','CPE label','text',{maxLength:200,placeholder:'Customer router'}),reason()],d=>api('/cpe','POST',{...d,tenant_id:tenant.id})); } catch(err) { notice(err.message,true); } }
    function routerForm(row) {
        modal(row ? 'Edit router' : 'Add MikroTik router', 'RouterOS v7 REST over HTTPS with a trusted certificate is required. Saving registers settings; use Test connection separately. Leave an existing password blank to retain it.', [
            field('name','Router name','text',{value:row?.name||'',maxLength:100}), field('host','IPv4 address or DNS host','text',{value:row?.host||'',placeholder:'router.example.com'}), field('port','HTTPS port','number',{value:row?.port||443,min:1,max:65535,step:1}), field('api_username','Router API username','text',{value:row?.api_username||''}), field('password','Router API password','password',{required:!row,autocomplete:'new-password'}), ...(row?[reason()]:[])
        ], d=>api('/routers'+(row?'/'+row.id:''),row?'PATCH':'POST',{...d,port:Number(d.port)}));
    }
    async function checkConnection(route) {
        notice('Checking connection…');
        try { const result=await api(route,'POST',{}); notice(result.reachable ? 'Connection check passed'+(result.identity?': '+result.identity:'.') : result.error,!result.reachable); } catch(err){notice(err.message,true);}
    }
    async function networkContent() {
        const [data,settings]=await Promise.all([api('/routers'+(showArchived.routers?'?include_archived=true':'')),api('/gateways')]);
        const selected=settings.gateways.find(g=>g.provider_name==='MIKROTIK_ROUTER'&&g.is_active)?.configuration.nas_id;
        const headerActions=el('div',undefined,'actions');headerActions.append(button('Add router',()=>routerForm()),archivedToggle('routers',load));
        const p=panel('MikroTik routers','Register multiple PPPoE routers. Hotspot provisioning currently uses one selected default router per ISP. Setup script downloads a plan-aware RouterOS file you review and import; it never contains the saved router password.',headerActions);
        p.append(table([['Name',r=>r.name],['HTTPS address',r=>r.host+':'+r.port],['Hotspot default',r=>r.id===selected?'Selected':'—'],['RADIUS',r=>r.radius_enabled?'Bound to '+r.radius_source_ip:'Not bound'],['Status',r=>r.archived_at?badge('ARCHIVED'):badge('ACTIVE')],['Actions',r=>{
            const a=el('div',undefined,'actions');
            if(r.archived_at){a.append(button('Restore',()=>restoreRecord('Restore router','The router returns to normal lists. Test it and review its linked services before using it again.','/routers/'+r.id+'/restore',load,'Router restored.'),true));return a;}
            a.append(button('Edit',()=>routerForm(r),true),button('Test connection',()=>checkConnection('/routers/'+r.id+'/test'),true),button('Setup script',()=>downloadRouterScript(r),true),button('Use for Hotspot',()=>modal('Set default Hotspot router','Future Hotspot provisioning uses this router. Existing sessions are not migrated.',[reason()],d=>api('/routers/'+r.id+'/hotspot','POST',d)),true));
            if(!r.radius_enabled)a.append(button('Bind RADIUS',()=>modal('Bind RADIUS source','Requires a separately deployed FreeRADIUS bridge. Binding records the NAS source; it does not configure RouterOS or install FreeRADIUS.',[field('source_ip','NAS RADIUS source IPv4 address'),reason()],d=>api('/routers/'+r.id+'/radius','POST',d)),true));
            a.append(button('Archive / remove',()=>archiveRecord('Archive or remove router','A router linked to active services or selected as the default Hotspot router cannot be removed. A router with RADIUS history is archived; an unused router is deleted. Type the router name exactly to confirm.','/routers/'+r.id,r.name,result=>result.deleted?'Router deleted.':'Router archived and hidden from normal lists.',load),true));
            return a;
        }]],data.routers));return p;
    }
    function gatewayForm(provider,row,slug) {
        const mpesa=provider==='MPESA_DARAJA', sms=provider==='AFRICAS_TALKING_SMS', configuration=row?.configuration||{}, secrets=row?.configured_secrets||{};
        const secret=(name,label)=>field(name,label+(secrets[name]?' (saved; blank keeps it)':''),'password',{required:!secrets[name],autocomplete:'new-password'});
        const fields=mpesa?[
            field('environment','Daraja environment','select',{value:configuration.environment||'sandbox',options:[['sandbox','Sandbox'],['production','Production']]}),field('consumer_key','Consumer key','text',{value:configuration.consumer_key||''}),secret('consumer_secret','Consumer secret'),field('shortcode','Business shortcode','text',{value:configuration.shortcode||'',pattern:'[0-9]{1,20}'}),secret('passkey','STK passkey'),field('callback_url','Public HTTPS callback URL','url',{value:configuration.callback_url||'',placeholder:'https://billing.example.com/webhooks/'+slug+'/mpesa'})
        ]:sms?[
            field('environment','Environment','select',{value:configuration.environment||'sandbox',options:[['sandbox','Sandbox'],['production','Production']]}),field('username','Africa\'s Talking username','text',{value:configuration.username||'',maxLength:100}),secret('api_key','API key'),field('sender_id','Registered sender ID (optional in sandbox)','text',{value:configuration.sender_id||'',maxLength:30})
        ]:[field('base_url','Aggregator API base URL','url',{value:configuration.base_url||''}),secret('api_key','API key'),secret('webhook_secret','Webhook signing secret')];
        const title=mpesa?'M-Pesa Daraja settings':sms?'Africa\'s Talking SMS settings':'Aggregator adapter settings';
        const help='Credentials belong to this ISP and are encrypted at rest. Blank saved secrets are preserved. '+(mpesa?'Saving does not initiate a payment. Use the public HTTPS callback route for this ISP.':sms?'Invoice and reminder messages are queued only while this gateway is enabled. A failed SMS never changes an invoice or access decision.':'Saving does not initiate a payment. This is a generic aggregator adapter; confirm the provider implements the existing adapter contract before enabling.');
        modal(title,help,[...fields,field('is_active',sms?'SMS delivery':'Enabled','select',{value:String(row?.is_active??true),options:[['true','Enabled'],['false','Disabled']]}),reason()],d=>{const {reason,is_active,...credentials}=d;return api('/gateways/'+provider,'PUT',{credentials,is_active:is_active==='true',reason});});
    }
    async function gatewayContent() {
        const [data,me]=await Promise.all([api('/gateways'),api('/me')]);const content=el('div');
        for(const [provider,label] of [['MPESA_DARAJA','M-Pesa Daraja'],['AIRTEL_MONEY','Aggregator adapter (AIRTEL_MONEY)'],['AFRICAS_TALKING_SMS','Africa\'s Talking SMS']]){
            const row=data.gateways.find(g=>g.provider_name===provider),sms=provider==='AFRICAS_TALKING_SMS',p=panel(label,'Status: '+(row?(row.is_active?'Enabled':'Disabled'):'Not configured'),button(row?'Edit settings':'Configure',()=>gatewayForm(provider,row,me.tenant?.slug||'default')));
            p.append(el('p',row?'Saved secrets: '+(Object.keys(row.configured_secrets).filter(k=>row.configured_secrets[k]).join(', ')||'none'):sms?'Connect this ISP’s own Africa’s Talking account so subscribers receive invoice and reminder SMS.':'Add this ISP’s own payment credentials.'));
            if(sms)p.append(el('p','Enabling SMS does not send old invoices; only messages queued while the gateway was active are delivered. The notification worker must be running. Delivery failures remain visible in the subscriber message history.','muted'));
            if(mpesaProvider(provider)){
                const slug=me.tenant?.slug||'default';p.append(el('p','Subscriber renewal portal: '+window.location.origin+'/renew/?isp='+encodeURIComponent(slug)),el('p','Daraja C2B confirmation: https://YOUR-PUBLIC-HOST/webhooks/'+slug+'/mpesa/c2b/confirmation'),el('p','Daraja C2B validation: https://YOUR-PUBLIC-HOST/webhooks/'+slug+'/mpesa/c2b/validation'),el('p','Register these public HTTPS URLs in Daraja. C2B receipt ingestion requires the server and reverse proxy source-IP allowlist; local setup alone cannot receive live payments.'));
            }
            if(row){const actions=el('div',undefined,'actions');actions.append(button(row.is_active?'Disable':'Enable',()=>modal(sms?'Change SMS delivery':'Change payment availability',sms?'This controls whether queued subscriber messages are submitted to Africa’s Talking. It does not delete queued or sent history.':'This changes whether future payments can use this adapter.',[reason()],d=>api('/gateways/'+provider,'PUT',{credentials:{},is_active:!row.is_active,reason:d.reason})),true));if(mpesaProvider(provider)&&row.is_active)actions.append(button('Check OAuth credentials',()=>checkConnection('/gateways/'+provider+'/test'),true));actions.append(button('Remove settings',()=>archiveRecord('Remove gateway settings','This deletes the saved credentials and configuration for this provider. Issued invoices, subscriber messages and payment history are kept. The provider can be configured again later. Type the provider name exactly to confirm.','/gateways/'+provider,provider,()=>'Gateway settings deleted.',load,'DELETE','Remove settings'),true));p.append(actions);}content.append(p);
        }return content;
    }
    function mpesaProvider(provider){return provider==='MPESA_DARAJA';}
    async function serviceDetail(customer,service) {
        try {
            const selectedEpoch=epoch,[data,routers,billing,plans,vouchers]=await Promise.all([api('/services/'+service.id+'/network'),api('/routers'),api('/services/'+service.id+'/billing-policy'),api('/plans'),api('/services/'+service.id+'/vouchers')]);if(selectedEpoch!==epoch||!token)return;
            const n=data.network,p=panel(service.service_reference,'Status: '+n.status+' · '+service.access_type+(service.archived_at?' · Archived':''),button('Refresh service',()=>serviceDetail(customer,service),true)),actions=el('div',undefined,'actions');
            if(service.archived_at){
                p.append(el('p','This service is archived. Invoices, receipts and network history are retained. Restore it before editing the plan, billing policy or PPPoE configuration.','muted'));
                actions.append(button('Restore service',()=>restoreRecord('Restore service','Restoring returns the service to normal lists. Automatic billing stays disabled until you enable it again.','/services/'+service.id+'/restore',()=>subscriberDetail(customer),'Service restored.'),true));
            }else{
                actions.append(button('Edit service',()=>editService(customer,service,plans.plans,()=>serviceDetail(customer,service)),true),button('Archive / remove service',()=>archiveRecord('Archive or remove service','A draft service with no invoices, vouchers, messages, router jobs or RADIUS history is physically deleted. Otherwise it is archived and automatic billing is disabled. Restricted or disconnected services must first be restored to paid access or manually suspended. Type the service reference or permanent account exactly to confirm.','/services/'+service.id,service.service_reference,result=>result.deleted?'Service deleted.':'Service archived and automatic billing disabled.',()=>subscriberDetail(customer)),true));
            }
            p.append(el('p','Permanent billing account: '+service.billing_account));
            p.append(el('p','Plan: '+service.plan_name+' · Amount due: '+money(service.outstanding_minor)+' · Paid until: '+(service.covered_until?date(service.covered_until):'Not paid')));
            const lastJob=(data.jobs||[])[0];
            p.append(el('p','Live access: '+accessLabel({...n,last_job_status:lastJob?.status,last_job_operation:lastJob?.operation,last_job_error:lastJob?.last_error})+' · Last router job: '+routerJob({last_job_status:lastJob?.status,last_job_operation:lastJob?.operation,last_job_error:lastJob?.last_error})));
            if(service.access_type==='PPPOE'){
                if(n.nas_id)actions.append(button('Renewal & expiry settings',()=>{
                    const b=billing.policy||{};
                    modal('Automatic PPPoE billing','Creates prepaid invoices in calendar-day periods. After the paid period ends, a worker either restricts the login to your renewal profile or disables it completely. Restriction requires address-list=billing-renewal and firewall rules that permit only DNS and this billing portal. A full disconnect removes access to the renewal portal as well. Saving is not a network test.',[
                        field('enabled','Automatic billing','select',{value:String(b.enabled??false),options:[['false','Disabled'],['true','Enabled']]}),field('cycle_days','Days per billing period','number',{value:b.cycle_days||30,min:1,max:366,step:1}),field('tax_bps','Approved tax rate in basis points','number',{value:b.tax_bps??0,min:0,max:10000,step:1}),field('restricted_profile','Restricted RouterOS PPP profile','text',{value:b.restricted_profile||''}),field('restricted_rate','Restricted upload / download rate','text',{value:b.restricted_rate||'128k/128k',pattern:'[0-9]+[kKmMgG]?/[0-9]+[kKmMgG]?'}),field('depletion_action','When the paid period ends','select',{value:b.depletion_action||'RESTRICT',options:[['RESTRICT','Restrict to the renewal portal (recommended)'],['DISCONNECT','Fully disconnect the PPPoE login']]}),field('network_reviewed','I configured and reviewed the restricted pool/firewall','select',{options:[['false','Select after reviewing the router configuration'],['true','Reviewed: only renewal access is permitted']]}),reason()
                    ],d=>api('/services/'+service.id+'/billing-policy','PUT',{...d,enabled:d.enabled==='true',cycle_days:Number(d.cycle_days),tax_bps:Number(d.tax_bps),network_reviewed:d.network_reviewed==='true'}),'Save billing policy',()=>serviceDetail(customer,service));
                },true));
                if(!n.nas_id&&n.status==='DRAFT')actions.append(button('Configure PPPoE',()=>{
                    if(!routers.routers.length)return notice('Add a router under Routers & network first.',true);
                    modal('Configure PPPoE','Use an existing RouterOS PPP profile whose rate matches this plan. The username defaults to the permanent PayBill account. RADIUS mode also requires a deployed bridge and a bound NAS.',[field('nas_id','Router','select',{options:routers.routers.map(r=>[r.id,r.name])}),field('username','Subscriber PPPoE username (defaults to PayBill account)','text',{value:service.billing_account,maxLength:64,pattern:'[a-zA-Z0-9_.@-]+'}),field('password','Subscriber PPPoE password','password',{autocomplete:'new-password'}),field('profile_name','Existing RouterOS PPP profile'),field('auth_mode','Authentication mode','select',{options:[['LOCAL','Router local PPP secret'],['RADIUS','RADIUS bridge']]}),reason()],d=>api('/services/'+service.id+'/network','POST',d),'Save configuration',()=>serviceDetail(customer,service));
                }));
                if(n.nas_id){p.append(el('p','Username: '+n.username+' · Profile: '+n.profile_name+' · Authentication: '+n.auth_mode+' · Session limit: '+n.max_sessions));
                    if(!service.archived_at)actions.append(button('Edit PPPoE settings',()=>modal('Edit PPPoE settings','Saved values are used by the next provisioning job and by RADIUS admission. Leave the password blank to keep the current one. The PPPoE username is permanent because it is the PayBill account.',[field('profile_name','RouterOS PPP profile','text',{value:n.profile_name||'',maxLength:100}),field('password','New subscriber password (blank keeps it)','password',{required:false,maxLength:128,autocomplete:'new-password'}),field('max_sessions','Maximum concurrent sessions','number',{value:n.max_sessions||1,min:1,max:16,step:1}),reason()],d=>{const body={profile_name:d.profile_name,max_sessions:Number(d.max_sessions),reason:d.reason};if(d.password)body.password=d.password;return api('/services/'+service.id+'/network','PATCH',body);},'Save settings',()=>serviceDetail(customer,service)),true));
                    actions.append(button('Reset PPPoE configuration',()=>archiveRecord('Reset PPPoE configuration','Only a draft service with automatic billing disabled and no pending router job can be reset. This removes the PPPoE profile, password and session limit only; billing policies, invoices and receipts are not touched. Type the service reference or PPPoE username exactly to confirm.','/services/'+service.id+'/network',n.username,()=>'PPPoE configuration reset.',()=>serviceDetail(customer,service),'DELETE','Reset configuration'),true));
                    if(!service.archived_at)for(const action of ['ACTIVATE','SUSPEND'])if((action==='ACTIVATE'?['DRAFT','SUSPENDED','ERROR']:['ACTIVE','ERROR']).includes(n.status))actions.append(button(action==='ACTIVATE'?'Connect now':'Disconnect now',()=>modal(action==='ACTIVATE'?'Connect service':'Disconnect service','A worker applies this change to the router. Queued does not mean completed; refresh this service to inspect the job result. Connect clears only the manual hold. An administrative hold or an unpaid invoice stays in force, so a paid connection may still be restricted.',[reason()],d=>api('/services/'+service.id+'/network-state','POST',{...d,action}),'Queue change',()=>serviceDetail(customer,service)),true));
                    if(billing.policy)actions.append(button(billing.policy.admin_disabled?'Clear admin hold':'Administrative hold',()=>modal(billing.policy.admin_disabled?'Clear administrative hold':'Set administrative hold','This hold is separate from the manual suspend button and from an unpaid invoice. Clearing one does not clear the others. Subscriber network workers keep running.',[reason()],d=>api('/services/'+service.id+'/restrictions','PUT',{code:'ADMIN',enabled:!billing.policy.admin_disabled,reason:d.reason}),'Save hold',()=>serviceDetail(customer,service)),true));
                    if(billing.policy&&!service.archived_at)actions.append(button('Reset billing policy',()=>modal('Reset billing policy','Only available while automatic billing is disabled, the service is paid or manually suspended, no manual or administrative hold is active and no router job is pending. This deletes only the billing policy; invoices, receipts and their allocations remain immutable.',[reason()],d=>api('/services/'+service.id+'/billing-policy','DELETE',d),'Reset policy',()=>serviceDetail(customer,service)),true));
                }
            }else p.append(el('p','Hotspot purchases use the selected default router and issue vouchers through the payment worker. PPPoE controls do not apply to this service.'));
            p.append(actions,el('h3','Provisioning jobs (latest 50)'),table([['Operation',r=>r.operation],['Status',r=>badge(r.status)],['Attempts',r=>r.attempts],['Last error',r=>r.last_error||'—']],data.jobs));
            if(n.auth_mode==='RADIUS'){
                const sessions=await api('/services/'+service.id+'/sessions');if(selectedEpoch!==epoch||!token)return;
                if(!service.archived_at)actions.append(button('Concurrent login limit',()=>modal('RADIUS session limit','This changes admission of future logins. It does not disconnect existing sessions.',[field('max_sessions','Maximum concurrent sessions','number',{value:n.max_sessions||1,min:1,max:16,step:1}),reason()],d=>api('/services/'+service.id+'/radius-policy','PUT',{...d,max_sessions:Number(d.max_sessions)}),'Save policy',()=>serviceDetail(customer,service)),true));
                p.append(el('h3','RADIUS accounting sessions (latest 100)'),table([['Username',r=>r.username],['IP address',r=>r.framed_ip||'—'],['State',r=>r.stopped_at?'Closed':r.stale?'Stale — verify router':'Open'],['Last event',r=>r.last_event_at?new Date(r.last_event_at).toLocaleString():'—'],['Bytes in / out',r=>r.input_bytes+' / '+r.output_bytes]],sessions.sessions));
            }
            if(service.access_type==='HOTSPOT')p.append(el('h3','Vouchers (latest 100)'),table([['Username',r=>r.username],['Active',r=>badge(r.is_active?'ACTIVE':'DISABLED')],['Provisioned on router',r=>r.router_provisioned?'Yes':'No'],['Revoked',r=>r.revoked_at?date(r.revoked_at):'—'],['Reason',r=>r.revoke_reason||'—'],['Action',r=>r.revoked_at?el('span','Revoked','muted'):button('Revoke voucher',()=>archiveRecord('Revoke voucher','Revocation disables the voucher and, when it was provisioned on the router, queues its removal. Payment and usage history are kept. Type the voucher username exactly to confirm.','/vouchers/'+r.id+'/revoke',r.username,result=>result.router_cleanup_queued?'Voucher revoked. Router cleanup was queued.':'Voucher revoked.',()=>serviceDetail(customer,service),'POST','Revoke voucher'),true)]],vouchers.vouchers,'No vouchers are linked to this service.'));
            $('content').replaceChildren(button('Back to subscriber',()=>subscriberDetail(customer),true),p);
        }catch(err){notice(err.message,true);}
    }
    async function subscriberDetail(row) {
        try {
            const session = token, selectedEpoch = epoch, data = await api('/subscribers/' + row.id), plans = await api('/plans');
            if (!token || token !== session || selectedEpoch !== epoch) return;
            const customer = data.subscriber;
            const header = el('div', undefined, 'actions');
            const addService = accessType => {
                const active = plans.plans.filter(p => p.is_active && planTypeOf(p) === accessType);
                if (!active.length) return notice('Create an active ' + (accessType === 'PPPOE' ? 'PPPoE plan' : 'Hotspot package') + ' first.', true);
                modal('Add ' + (accessType === 'PPPOE' ? 'PPPoE' : 'Hotspot') + ' service', 'New services begin as drafts. Network activation is a separate operation. The IP address and expiry date are connection details only; they do not change billing or issue an invoice.', [field('service_reference', 'Service reference'), field('access_type', 'Access type', 'select', { value: accessType, options: [[accessType, accessType === 'PPPOE' ? 'PPPoE' : 'Hotspot']] }), field('plan_id', accessType === 'PPPOE' ? 'PPPoE plan' : 'Hotspot package', 'select', { options: active.map(p => [p.id, p.plan_name + ' — KES ' + p.price_kes + ' · ' + formatPlanDuration(p)]) }), field('ip_address', 'Assigned IP address (optional)', 'text', { required: false, maxLength: 45 }), field('expire_date', 'Connection expiry date (optional)', 'date', { required: false })], d => api('/subscribers/' + row.id + '/services', 'POST', { ...d, plan_id: Number(d.plan_id) }));
            };
            if (customer.archived_at) {
                header.append(button('Restore subscriber', () => restoreRecord('Restore subscriber', 'Restoring returns the customer to normal lists. Their services stay archived until restored individually.', '/subscribers/' + customer.id + '/restore', () => subscriberDetail(customer), 'Subscriber restored.'), true));
            } else {
                header.append(button('Add PPPoE service', () => addService('PPPOE')), button('Add Hotspot service', () => addService('HOTSPOT'), true), button('Edit contact', () => editSubscriber(customer, () => subscriberDetail(customer)), true), button('Archive / remove', () => archiveRecord('Archive or remove subscriber', 'A subscriber is physically deleted only when they have no services, receipts or message history. Otherwise the record is archived and hidden from normal lists. Archive every service first. Type the customer reference or full name exactly to confirm.', '/subscribers/' + customer.id, customer.external_reference, result => result.deleted ? 'Subscriber deleted.' : 'Subscriber archived and hidden from normal lists.', load), true));
            }
            const address = [customer.address_line1, customer.address_line2, customer.city, customer.county, customer.postal_code].filter(Boolean).join(', ');
            const container = panel(customer.display_name, 'Customer reference: ' + customer.external_reference + ' · Status: ' + (customer.status || 'ACTIVE') + ' · Joined: ' + date(customer.join_date) + (customer.archived_at ? ' · Archived' : '') + (address ? ' · ' + address : ''), header);
            container.append(el('p','PayBill accounts are permanent. For PPPoE services the account number is also the PPPoE username. Amount due is the sum of outstanding invoices; paid until is the end of the latest fully paid period. Live access reflects the last router outcome, not just the intended state.', 'muted'));
            container.append(table([['Service', r => r.service_reference], ['Plan', r => r.plan_name + ' · ' + money(Math.round(Number(r.price_kes) * 100))], ['Access', r => r.access_type], ['PPPoE user', r => r.pppoe_username || '—'], ['Status', r => { const wrap = el('div', undefined, 'actions'); wrap.append(badge(r.status)); if (r.archived_at) wrap.append(badge('ARCHIVED')); return wrap; }], ['Live access', r => accessLabel(r)], ['Last router job', r => routerJob(r)], ['Amount due', r => money(r.outstanding_minor)], ['Paid until', r => r.covered_until ? date(r.covered_until) : 'Not paid'], ['Automatic renewal', r => r.auto_billing ? 'Enabled' : 'Off'], ['PayBill account', r => r.billing_account], ['Manage', r => button('Manage service',()=>serviceDetail(customer,r),true)]], data.services, 'No services yet. Add a service to begin billing.'));
            $('content').replaceChildren(button('Back to subscribers', () => load(), true), container);
        } catch (err) { notice(err.message, true); }
    }
    async function billing(currentEpoch) {
        const data = await api('/subscribers?limit=200'); if (currentEpoch !== epoch) return;
        const p = panel('Subscriber billing', 'Choose a subscriber to view invoices and available receipts. Showing up to 200 contacts.');
        const label = el('label', 'Subscriber'), select = el('select'); select.id = 'billing-subscriber'; label.htmlFor = select.id; const blank = el('option', 'Choose a subscriber'); blank.value = ''; select.append(blank);
        data.subscribers.forEach(r => { const o = el('option', r.display_name + ' (' + r.external_reference + ')'); o.value = r.id; select.append(o); });
        select.value = subscriberId; label.append(select); p.append(label); $('content').replaceChildren(p); const details = el('div'); p.append(details);
        let selectionVersion = 0;
        const update = async () => {
            const selection = ++selectionVersion; subscriberId = select.value; details.replaceChildren(); if (!subscriberId) return;
            const chosen = subscriberId;
            try {
                const [customer, invoices, receipts, messages] = await Promise.all([api('/subscribers/' + chosen), api('/subscribers/' + chosen + '/invoices?limit=200'), api('/subscribers/' + chosen + '/receipts?limit=200'), api('/subscribers/' + chosen + '/notifications?limit=200')]);
                if (currentEpoch !== epoch || selection !== selectionVersion) return;
                const actions = el('div', undefined, 'actions');
                const mayBill = sessionRole !== 'ISP_STAFF' || sessionPermissions.includes('billing.write');
                if (mayBill) {
                    actions.append(button('Issue invoice', () => {
                    if (!customer.services.length) return notice('Add a service for this subscriber first.', true);
                    const request_key = crypto.randomUUID();
                    const service = customer.services[0];
                    const today = new Date().toISOString().slice(0, 10);
                    const periodEnd = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
                    const subtotal = String(Math.round(Number(service.price_kes) * 100));
                    modal('Issue invoice', 'The plan price is pre-filled as the amount owed; change it only for an approved adjustment. Add up to three immutable line items to itemise the charge; when any line is filled, its total replaces the subtotal. Issued invoices and line items cannot be edited. Verify the service, dates and approved tax rate before issuing.', [
                        field('service_id', 'Service', 'select', { options: customer.services.map(s => [s.id, s.service_reference + ' · ' + s.plan_name + ' · ' + s.billing_account]) }),
                        field('description', 'Description', 'text', { maxLength: 500, value: service.plan_name + ' subscription' }),
                        field('period_start', 'Period start (inclusive)', 'date', { value: today }),
                        field('period_end', 'Period end (exclusive)', 'date', { value: periodEnd }),
                        field('due_date', 'Due date', 'date', { value: today }),
                        field('subtotal_minor', 'Subtotal in KES minor units', 'text', { pattern: '[1-9][0-9]{0,11}', value: subtotal }),
                        field('tax_bps', 'Approved tax rate in basis points (0 = no tax)', 'number', { min: 0, max: 10000, step: 1, value: 0 }),
                        field('item1_description', 'Line 1 description (optional)', 'text', { required: false, maxLength: 500, placeholder: 'e.g. Monthly subscription' }),
                        field('item1_quantity', 'Line 1 quantity', 'number', { required: false, min: 1, max: 10000, step: 1 }),
                        field('item1_unit_price_minor', 'Line 1 unit price (minor units)', 'text', { required: false, pattern: '(0|[1-9][0-9]{0,11})' }),
                        field('item2_description', 'Line 2 description (optional)', 'text', { required: false, maxLength: 500 }),
                        field('item2_quantity', 'Line 2 quantity', 'number', { required: false, min: 1, max: 10000, step: 1 }),
                        field('item2_unit_price_minor', 'Line 2 unit price (minor units)', 'text', { required: false, pattern: '(0|[1-9][0-9]{0,11})' }),
                        field('item3_description', 'Line 3 description (optional)', 'text', { required: false, maxLength: 500 }),
                        field('item3_quantity', 'Line 3 quantity', 'number', { required: false, min: 1, max: 10000, step: 1 }),
                        field('item3_unit_price_minor', 'Line 3 unit price (minor units)', 'text', { required: false, pattern: '(0|[1-9][0-9]{0,11})' })
                    ], d => {
                        const items = [];
                        for (let line = 1; line <= 3; line += 1) {
                            const description = (d['item' + line + '_description'] || '').trim();
                            const quantity = d['item' + line + '_quantity'];
                            const unit_price_minor = d['item' + line + '_unit_price_minor'];
                            if (!description && !quantity && !unit_price_minor) continue;
                            if (!description || !quantity || !/^(0|[1-9][0-9]{0,11})$/.test(String(unit_price_minor || ''))) throw new Error('Complete every line item you start.');
                            items.push({ description, quantity: Number(quantity), unit_price_minor: String(unit_price_minor) });
                        }
                        const body = { ...d, tax_bps: Number(d.tax_bps), request_key };
                        for (let line = 1; line <= 3; line += 1) {
                            delete body['item' + line + '_description']; delete body['item' + line + '_quantity']; delete body['item' + line + '_unit_price_minor'];
                        }
                        if (items.length) {
                            body.items = items;
                            body.subtotal_minor = items.reduce((sum, item) => sum + BigInt(item.quantity) * BigInt(item.unit_price_minor), 0n).toString();
                        }
                        return api('/invoices', 'POST', body);
                    }, 'Issue invoice');
                    $('field-service_id').addEventListener('change', event => {
                        const chosenService = customer.services.find(s => s.id === event.target.value);
                        if (!chosenService) return;
                        $('field-description').value = chosenService.plan_name + ' subscription';
                        $('field-subtotal_minor').value = String(Math.round(Number(chosenService.price_kes) * 100));
                    });
                }), button('Record cash receipt', () => {
                    modal('Record cash receipt', 'Record only cash already received. Use the unique cashbook reference. Receipts cannot be edited or reassigned. Payment method and receiver are permanent receipt metadata.', [field('external_reference', 'Unique cashbook reference', 'text', { pattern: '[A-Za-z0-9._:-]{1,100}' }), field('payment_method', 'Payment method', 'select', { value: 'CASH', options: [['CASH', 'Cash'], ['BANK', 'Bank deposit'], ['MPESA_C2B', 'M-Pesa PayBill'], ['OTHER', 'Other']] }), field('received_by', 'Received by', 'text', { required: false, maxLength: 100, placeholder: 'Defaults to your account' }), amount(), reason()], d => api('/billing-receipts', 'POST', { ...d, subscriber_id: chosen, source: 'CASH_MANUAL' }), 'Confirm cash received');
                }, true), button('Associate transaction', () => {
                    modal('Associate confirmed transaction', 'Only SUCCESS transactions without Hotspot vouchers qualify. Verify subscriber ownership independently of the payer phone. The payment method and receiver are stored with the permanent receipt.', [field('transaction_id', 'Transaction ID'), field('external_reference', 'Exact checkout reference'), field('payment_method', 'Payment method', 'select', { value: 'MOBILE_MONEY', options: [['MOBILE_MONEY', 'Mobile money'], ['MPESA_C2B', 'M-Pesa PayBill'], ['BANK', 'Bank transfer'], ['OTHER', 'Other']] }), field('received_by', 'Received by', 'text', { required: false, maxLength: 100, placeholder: 'Defaults to your account' }), reason()], d => api('/billing-receipts', 'POST', { ...d, subscriber_id: chosen, source: 'TRANSACTION' }));
                    }, true));
                }
                const mayMessage = sessionRole !== 'ISP_STAFF' || sessionPermissions.includes('subscribers.write');
                details.append(el('h3', 'Services'), table([['Service', r => r.service_reference], ['Plan', r => r.plan_name + ' · ' + money(Math.round(Number(r.price_kes) * 100))], ['Access', r => r.access_type], ['PayBill account', r => r.billing_account], ['Live access', r => accessLabel(r)], ['Last router job', r => routerJob(r)], ['Amount due', r => money(r.outstanding_minor)], ['Paid until', r => r.covered_until ? date(r.covered_until) : 'Not paid'], ['Automatic renewal', r => r.auto_billing ? 'Enabled' : 'Off']], customer.services, 'No services yet. Add a service for this subscriber.'));
                details.append(actions, el('h3', 'Invoices (latest 200)'));
                details.append(table([['Invoice', r => '#' + r.invoice_number], ['Period', r => date(r.period_start) + ' to ' + date(r.period_end)], ['Due', r => date(r.due_date)], ['Total', r => money(r.total_minor)], ['Credited', r => money(r.credited_minor)], ['Outstanding', r => money(r.outstanding_minor)], ['Status', r => badge(r.payment_status)], ['Action', r => {
                    const group = el('div'); const pay = button('Allocate payment', () => {
                        const available = receipts.receipts.filter(x => BigInt(x.unallocated_minor) > 0n);
                        if (!available.length) return notice('Record an eligible receipt with available funds first.', true);
                        const request_key = crypto.randomUUID();
                        modal('Allocate payment to invoice #' + r.invoice_number, 'Outstanding: ' + money(r.outstanding_minor) + '. Confirm the amount before saving. Allocations cannot be edited.', [field('receipt_id', 'Receipt', 'select', { options: available.map(x => [x.id, x.external_reference + ' - available ' + money(x.unallocated_minor)]) }), amount(), reason()], d => api('/invoices/' + r.id + '/allocations', 'POST', { ...d, request_key }), 'Allocate payment');
                    }, true);
                    const credit = button('Credit note', () => {
                        const request_key = crypto.randomUUID();
                        modal('Issue credit note for invoice #' + r.invoice_number, 'Outstanding: ' + money(r.outstanding_minor) + '. A credit note is an append-only adjustment: the issued invoice is never edited. It cannot exceed the outstanding balance. Use a new invoice for a positive adjustment.', [
                            field('category', 'Category', 'select', { options: [['GOODWILL', 'Goodwill'], ['DISCOUNT', 'Approved discount'], ['CORRECTION', 'Correction'], ['WRITE_OFF', 'Write-off']] }),
                            amount(), reason(),
                        ], d => api('/credit-notes', 'POST', { ...d, invoice_id: r.id, request_key }), 'Issue credit note', () => update());
                    }, true);
                    pay.disabled = !mayBill || BigInt(r.outstanding_minor) === 0n;
                    credit.disabled = !mayBill || BigInt(r.outstanding_minor) === 0n;
                    group.append(pay, credit, button('History', async () => {
                        try { const history = await api('/invoices/' + r.id + '/allocations?limit=200'); if (currentEpoch !== epoch) return;
                            const section = panel('Invoice #' + r.invoice_number + ' allocations', 'Latest 200 entries. A reversal appends a compensating entry; the original row is never edited.');
                            const items = await api('/invoices/' + r.id + '/items'); if (currentEpoch !== epoch) return;
                            if (items.items.length) section.append(el('h3', 'Line items'), table([['Line', x => x.line_no], ['Description', x => x.description], ['Quantity', x => x.quantity], ['Unit price', x => money(x.unit_price_minor)], ['Total', x => money(x.total_minor)]], items.items, 'No itemised lines.'));
                            section.append(table([['Receipt ID', x => el('code', x.receipt_id)], ['Amount', x => money(x.amount_minor)], ['Recorded', x => date(x.created_at)], ['Reason', x => x.reason], ['Reversal', x => x.reversal_id ? el('span', 'Reversed ' + date(x.reversed_at) + ' · ' + x.reversal_reason, 'muted') : (mayBill ? button('Reverse', () => modal('Reverse allocation', 'This appends a full-value compensating entry, re-opens the invoice and pauses automatic allocation for the receipt. The original entry is kept. Reason is audited.', [reason()], d => api('/allocations/' + x.id + '/reverse', 'POST', { ...d, request_key: crypto.randomUUID() }), 'Reverse allocation', () => update()), true) : el('span', '-', 'muted'))]], history.allocations));
                            const credits = await api('/invoices/' + r.id + '/credit-notes?limit=200'); if (currentEpoch !== epoch) return;
                            section.append(el('h3', 'Credit notes'), table([['Recorded', x => date(x.created_at)], ['Category', x => badge(x.category)], ['Amount', x => money(x.amount_minor)], ['Reason', x => x.reason]], credits.credit_notes, 'No credit notes on this invoice.'));
                            details.append(section); section.scrollIntoView({ block: 'nearest' });
                        } catch (err) { notice(err.message, true); }
                    }, true)); return group;
                }]], invoices.invoices, 'No invoices yet. Issue the first invoice for this subscriber.'));
                details.append(el('h3', 'Receipts (latest 200)'), table([['Reference', r => r.external_reference], ['Source', r => r.source], ['Method', r => r.payment_method || '-'], ['Received by', r => r.received_by || '-'], ['Received', r => money(r.amount_minor)], ['Available', r => money(r.unallocated_minor)], ['Date', r => date(r.created_at)], ['Status', r => r.receipt_reversed ? badge('REVERSED') : 'Active'], ['Action', r => r.receipt_reversed ? el('span', 'Reversed', 'muted') : (mayBill ? button('Reverse', () => modal('Reverse receipt', 'Reverse only after reversing every allocation from this receipt. The compensating entry is appended; the receipt stays in history. Reason is audited.', [reason()], d => api('/billing-receipts/' + r.id + '/reverse', 'POST', { ...d, request_key: crypto.randomUUID() }), 'Reverse receipt', () => update()), true) : el('span', '-', 'muted'))]], receipts.receipts, 'No receipts recorded.'));
                details.append(el('h3', 'Subscriber messages (latest 200)'), table([['Kind', r => badge(r.kind)], ['Recipient', r => r.recipient], ['Status', r => badge(r.status)], ['Attempts', r => r.attempts], ['Message', r => r.body], ['Queued', r => date(r.created_at)], ['Sent', r => r.sent_at ? date(r.sent_at) : '-'], ['Provider reference', r => r.provider_reference || '-'], ['Action', r => {
                    if (!mayMessage) return el('span', '-', 'muted');
                    if (r.status === 'QUEUED') return button('Cancel', () => archiveRecord('Cancel queued message', 'Cancelling prevents the SMS worker from submitting this message. The message row is kept with a cancellation reason. Type the recipient number exactly to confirm.', '/notifications/' + r.id + '/cancel', r.recipient, () => 'Queued message cancelled.', update, 'POST', 'Cancel message'), true);
                    if (['SENT', 'FAILED', 'CANCELLED'].includes(r.status)) return button('Delete', () => archiveRecord('Delete message record', 'Only terminal messages can be deleted. This removes the message row but not its invoice, receipt or access history. Type the recipient number exactly to confirm.', '/notifications/' + r.id, r.recipient, () => 'Message record deleted.', update, 'DELETE', 'Delete message'), true);
                    return el('span', 'With SMS worker', 'muted');
                }]], messages.notifications, 'No invoice or reminder messages have been queued. Messages are queued only while this ISP has an active SMS gateway.'));
            } catch (err) { if (currentEpoch === epoch) notice(err.message, true); }
        };
        select.addEventListener('change', update); await update();
    }
    async function paybillContent() {
        const section = panel('PayBill confirmations', 'Confirmations are matched by the permanent service account, never the payer phone. Unmatched money stays here until an operator assigns it; receipts cannot be reassigned after matching.');
        const state = { status: 'REVIEW', q: '', offset: 0 };
        const form = el('div', undefined, 'filters');
        const statusLabel = el('label', 'Show'), statusSelect = el('select');
        [['REVIEW', 'Unmatched'], ['MATCHED', 'Matched'], ['ALL', 'All']].forEach(([value, text]) => {
            const option = el('option', text); option.value = value; statusSelect.append(option);
        });
        const searchLabel = el('label', 'Account or receipt contains'), search = el('input');
        search.placeholder = 'P0000000001'; search.maxLength = 100; search.autocomplete = 'off';
        statusLabel.append(statusSelect); searchLabel.append(search);
        form.append(statusLabel, searchLabel, button('Apply filters', () => {
            state.status = statusSelect.value; state.q = search.value.trim(); state.offset = 0; refresh();
        }, true));
        const summaryLine = el('p', 'Loading queue...', 'muted'), results = el('div');
        section.append(form, summaryLine, results);
        let version = 0;
        function localPager(total) {
            const pagerEl = el('div', undefined, 'pager');
            const previous = button('Previous', () => { state.offset = Math.max(0, state.offset - 50); refresh(); }, true);
            const next = button('Next', () => { state.offset += 50; refresh(); }, true);
            previous.disabled = state.offset === 0;
            next.disabled = state.offset + 50 >= total;
            const from = total === 0 ? 0 : state.offset + 1, to = Math.min(state.offset + 50, total);
            pagerEl.append(previous, el('span', 'Records ' + from + '–' + to + ' of ' + total), next);
            return pagerEl;
        }
        async function refresh() {
            const current = ++version;
            const params = new URLSearchParams({ status: state.status, limit: '50', offset: String(state.offset) });
            if (state.q) params.set('q', state.q);
            try {
                const data = await api('/paybill-payments?' + params.toString());
                if (current !== version) return;
                summaryLine.textContent = 'Unmatched: ' + data.summary.review + ' (' + money(data.summary.review_amount_minor) + ') · older than ' +
                    data.summary.stale_after_minutes + ' min: ' + data.summary.stale_review + ' · matched: ' + data.summary.matched +
                    (data.summary.oldest_review_at ? ' · oldest unmatched ' + new Date(data.summary.oldest_review_at).toLocaleString() : '');
                results.replaceChildren(table([
                    ['Receipt', r => r.receipt_number],
                    ['Account entered', r => r.account_reference],
                    ['Service', r => r.billing_account ? r.billing_account + (r.display_name ? ' · ' + r.display_name : '') : '-'],
                    ['Amount', r => money(r.amount_minor)],
                    ['Received', r => new Date(r.created_at).toLocaleString()],
                    ['Status', r => badge(r.status)],
                    ['Action', r => r.status === 'REVIEW' ? button('Match service', () => modal('Match PayBill receipt', 'Verify the payer intended this service account. Matched receipts cannot be reassigned.', [field('billing_account', 'Permanent service billing account', 'text', { pattern: 'P([0-9]{10}|[A-F0-9]{16})' }), reason()], d => api('/paybill-payments/' + r.id + '/match', 'POST', d), 'Match receipt', refresh), true) : (r.billing_account || 'Recorded')]
                ], data.payments, 'No PayBill confirmations match this filter.'), localPager(data.total));
            } catch (err) {
                if (current === version) { summaryLine.textContent = ''; results.replaceChildren(el('p', err.message, 'muted')); }
            }
        }
        await refresh();
        return section;
    }
    async function staffContent() {
        const data = await api('/staff');
        const permissionLabel = value => value.replace(/\./g, ' · ').replace(/\b[a-z]/g, character => character.toUpperCase());
        const options = sessionCapabilities.map(value => [value, permissionLabel(value)]);
        const p = panel('ISP staff accounts', 'Staff accounts start with no access. Grant only the actions each person needs; ISP administrators keep full access and are managed by the platform owner.', button('Invite staff member', () => modal(
            'Invite staff member',
            'A one-time sign-in link will be shown for you to copy and share privately; nothing is emailed. Choose the permissions this person may use. They can be changed later.',
            [{ name: 'permissions', label: 'Allowed actions', type: 'checkboxes', options }],
            d => api('/staff', 'POST', { permissions: d.permissions }), 'Create invitation')));
        p.append(table([['Username', r => r.username], ['Permissions', r => r.permissions.length ? r.permissions.map(permissionLabel).join(', ') : el('span', 'No access', 'muted')],
            ['Status', r => badge(r.is_active ? 'ACTIVE' : 'DISABLED')], ['Actions', r => {
                const actions = el('div', undefined, 'actions');
                actions.append(button('Edit access', () => modal('Edit access for ' + r.username,
                    'Changing permissions signs this member out on their next request. Review the selected actions carefully; staff cannot grant themselves more access.',
                    [{ name: 'permissions', label: 'Allowed actions', type: 'checkboxes', options, value: r.permissions },
                     field('confirm', 'Type "' + r.username + '" exactly to confirm', 'text', { autocomplete: 'off' }), reason()],
                    d => api('/staff/' + r.id, 'PATCH', { permissions: d.permissions, confirm: d.confirm, reason: d.reason }), 'Save access'), true));
                actions.append(button(r.is_active ? 'Disable' : 'Enable', () => modal((r.is_active ? 'Disable ' : 'Enable ') + r.username,
                    'Disabling keeps all history but blocks sign-in immediately. Re-enable the account from this row later.',
                    [field('confirm', 'Type "' + r.username + '" exactly to confirm', 'text', { autocomplete: 'off' }), reason()],
                    d => api('/staff/' + r.id, 'PATCH', { is_active: !r.is_active, confirm: d.confirm, reason: d.reason }), r.is_active ? 'Disable account' : 'Enable account'), true));
                if (r.is_active) actions.append(button('Recovery link', () => modal('Recovery link for ' + r.username,
                    'The member uses this one-time link to choose a new password. Their existing permissions and sign-in name stay unchanged.',
                    [], () => api('/staff/' + r.id + '/password', 'POST', {}), 'Create link'), true));
                return actions;
            }]], data.staff, 'No staff accounts yet. Invite a colleague to give them scoped access.'));
        return p;
    }
    async function customerBalancesContent() {
        const data = await api('/customer-balances?limit=200');
        const p = panel('Customer balances', 'Balances are derived from the immutable invoice, receipt, allocation, reversal and credit-note ledger. Reversals reduce collected totals; credit notes reduce outstanding balances without changing cash collected.');
        p.append(table([['Customer', r => el('code', r.customer_id)], ['Outstanding', r => money(r.running_balance_minor)], ['Last ledger activity', r => r.last_updated ? new Date(r.last_updated).toLocaleString() : '-']], data.balances, 'No customers yet.'));
        return p;
    }
    async function expensesContent() {
        const params = new URLSearchParams();
        if (expenseFrom) params.set('from', expenseFrom);
        if (expenseTo) params.set('to', expenseTo);
        const suffix = params.toString() ? '?' + params.toString() : '';
        const [data, totals] = await Promise.all([api('/expenses?limit=200' + suffix), api('/expenses/totals' + suffix)]);
        const mayWrite = sessionRole !== 'ISP_STAFF' || sessionPermissions.includes('billing.write');
        const actions = el('div', undefined, 'actions');
        if (mayWrite) actions.append(button('Record expense', () => modal('Record expense', 'Expenses are append-only financial evidence. A correction must be entered as a new expense that references the original; existing entries cannot be edited or deleted.', [field('category', 'Category', 'text', { maxLength: 50, placeholder: 'e.g. ROUTER, FUEL, RENT' }), amount(), field('expense_date', 'Expense date', 'date', { value: new Date().toISOString().slice(0, 10) }), field('description', 'Description', 'textarea', { maxLength: 1000 }), field('recorded_by', 'Recorded by', 'text', { required: false, maxLength: 100 })], d => api('/expenses', 'POST', d), 'Record expense')));
        const fromLabel = el('label', 'From'), fromInput = el('input'); fromInput.type = 'date'; fromInput.value = expenseFrom; fromInput.setAttribute('aria-label', 'Expense start date'); fromLabel.append(fromInput);
        const toLabel = el('label', 'To'), toInput = el('input'); toInput.type = 'date'; toInput.value = expenseTo; toInput.setAttribute('aria-label', 'Expense end date'); toLabel.append(toInput);
        actions.append(fromLabel, toLabel, button('Apply range', () => { expenseFrom = fromInput.value; expenseTo = toInput.value; load(); }, true));
        const p = panel('Expenses and profit & loss', 'Net collected is derived from receipts and receipt reversals. Credit notes reduce invoice balances but are not cash collected. Expense entries are immutable; monthly profit is collected cash minus recorded expenses.', actions);
        const stats = el('div', undefined, 'stats');
        [[totals.net_minor, 'Net profit'], [totals.total_minor, 'Expenses in range']].forEach(([value, label]) => { const stat = el('div', undefined, 'stat'); stat.append(el('strong', money(value)), el('span', label)); stats.append(stat); });
        p.append(stats);
        p.append(el('h3', 'Monthly profit & loss'), table([['Month', r => r.month], ['Collected', r => money(r.collected_minor)], ['Expenses', r => money(r.expense_minor)], ['Net', r => money(r.net_minor)], ['Entries', r => r.receipt_count + ' receipts · ' + r.expense_count + ' expenses']], totals.profit_loss, 'No collected cash or expenses in this range.'));
        p.append(el('h3', 'Expenses (latest 200)'), table([['Date', r => date(r.expense_date)], ['Category', r => badge(r.category)], ['Description', r => r.description], ['Amount', r => money(r.amount_minor)], ['Recorded by', r => r.recorded_by || '-']], data.expenses, 'No expenses recorded in this range.'));
        return p;
    }
    async function supportTicketsContent() {
        const [data, contacts] = await Promise.all([api('/support-tickets?limit=200'), api('/subscribers?limit=200')]);
        const mayWrite = sessionRole !== 'ISP_STAFF' || sessionPermissions.includes('subscribers.write');
        const actions = el('div', undefined, 'actions');
        if (mayWrite) actions.append(button('Open ticket', () => modal('Open support ticket', 'Tickets are operational records. Messages and closure reasons are kept with the ticket; closing, archiving and restoring are audited.', [field('subscriber_id', 'Subscriber', 'select', { options: contacts.subscribers.map(s => [s.id, s.display_name + ' (' + s.external_reference + ')']) }), field('subject', 'Subject', 'text', { maxLength: 200 }), field('description', 'Description', 'textarea', { maxLength: 5000, minLength: 10 }), field('assigned_to', 'Assigned to', 'text', { required: false, maxLength: 100 })], d => api('/support-tickets', 'POST', d), 'Open ticket')));
        const p = panel('Support tickets', 'Tickets track customer support work separately from billing. They never change invoices, balances or network access.', actions);
        const detail = el('div');
        p.append(table([['Subject', r => r.subject], ['Customer', r => r.customer_name || r.external_reference], ['Status', r => badge(r.status)], ['Assigned', r => r.assigned_to || '-'], ['Opened', r => new Date(r.created_at).toLocaleString()], ['Open', r => button('View thread', () => showTicket(r), true)]], data.tickets, 'No support tickets yet.'));
        p.append(detail);
        async function showTicket(row) {
            try {
                const thread = await api('/support-tickets/' + row.id);
                const section = panel(thread.ticket.subject, 'Customer: ' + (thread.ticket.customer_name || thread.ticket.external_reference) + ' · Status: ' + thread.ticket.status + (thread.ticket.archived_at ? ' · Archived' : ''));
                section.append(el('p', thread.ticket.description));
                section.append(el('h3', 'Messages'), table([['Author', r => r.author], ['Message', r => r.body], ['Posted', r => new Date(r.created_at).toLocaleString()]], thread.messages, 'No messages yet.'));
                if (mayWrite) {
                    const controls = el('div', undefined, 'actions');
                    if (thread.ticket.archived_at) {
                        controls.append(button('Restore ticket', () => restoreRecord('Restore ticket', 'Restoring returns the ticket to normal lists. Its messages and history are unchanged.', '/support-tickets/' + row.id + '/restore', () => showTicket(row), 'Ticket restored.'), true));
                    } else {
                        controls.append(button('Add message', () => modal('Add ticket message', 'Messages are append-only and remain with the ticket.', [field('body', 'Message', 'textarea', { maxLength: 5000 })], d => api('/support-tickets/' + row.id + '/messages', 'POST', d), 'Post message', () => showTicket(row)), true));
                        if (thread.ticket.status === 'OPEN') controls.append(button('Mark pending', () => api('/support-tickets/' + row.id + '/status', 'PATCH', { status: 'PENDING' }).then(() => showTicket(row)).catch(err => notice(err.message, true)), true));
                        if (['OPEN', 'PENDING'].includes(thread.ticket.status)) controls.append(button('Resolve', () => modal('Resolve ticket', 'Resolving a ticket records a reason and requires its subject to be typed exactly. The ticket and messages are retained.', [field('confirm', 'Type "' + thread.ticket.subject + '" exactly to confirm', 'text'), reason()], d => api('/support-tickets/' + row.id + '/status', 'PATCH', { status: 'RESOLVED', close_reason: d.reason, confirm: d.confirm }), 'Resolve ticket', () => showTicket(row)), true));
                        controls.append(button('Archive ticket', () => archiveRecord('Archive ticket', 'Archiving hides the ticket from normal lists and keeps every message. Type the subject exactly to confirm.', '/support-tickets/' + row.id + '/archive', thread.ticket.subject, () => 'Ticket archived.', () => load(), 'POST'), true));
                    }
                    section.append(controls);
                }
                detail.replaceChildren(section); section.scrollIntoView({ block: 'nearest' });
            } catch (err) { notice(err.message, true); }
        }
        return p;
    }
    async function trafficLogsContent() {
        const data = await api('/traffic-logs?limit=200');
        const p = panel('Traffic log', 'Storage only. These counters are mirrored from trusted RADIUS accounting for investigation and capacity planning. They are never rated, do not charge quotas and cannot change a subscriber balance.');
        p.append(table([['Service', r => el('code', r.service_id)], ['Subscriber', r => el('code', r.subscriber_id)], ['Recorded', r => new Date(r.occurred_at).toLocaleString()], ['Bytes in', r => r.bytes_in], ['Bytes out', r => r.bytes_out]], data.samples, 'No traffic samples recorded yet.'));
        return p;
    }
    async function reportsContent() {
        const params = new URLSearchParams();
        if (reportFrom) params.set('from', reportFrom);
        if (reportTo) params.set('to', reportTo);
        const querySuffix = params.toString() ? '?' + params.toString() : '';
        const data = await api('/reports/summary' + querySuffix);
        const report = panel('Revenue reports', 'Figures are derived from the same immutable invoice, receipt, reversal and credit-note ledger used by subscriber balances. Reversals reduce collected totals; credit notes reduce outstanding balances without editing issued invoices. The window uses inclusive calendar days in UTC.');
        const controls = el('div', undefined, 'actions');
        const fromLabel = el('label', 'From'), fromInput = el('input');
        fromInput.type = 'date'; fromInput.value = data.range.from; fromInput.setAttribute('aria-label', 'Report start date'); fromLabel.append(fromInput);
        const toLabel = el('label', 'To'), toInput = el('input');
        toInput.type = 'date'; toInput.value = data.range.to; toInput.setAttribute('aria-label', 'Report end date'); toLabel.append(toInput);
        controls.append(fromLabel, toLabel, button('Apply range', () => { reportFrom = fromInput.value; reportTo = toInput.value; load(); }));
        report.append(controls);
        const stats = el('div', undefined, 'stats');
        [[data.invoices.invoicedMinor, 'Invoiced'], [data.receipts.netMinor, 'Net collected'],
         [data.invoices.creditedMinor, 'Credit notes'], [data.invoices.outstandingMinor, 'Outstanding'],
         [data.receipts.unallocatedMinor, 'Unallocated receipts']]
            .forEach(([value, label]) => { const stat = el('div', undefined, 'stat'); stat.append(el('strong', money(value)), el('span', label)); stats.append(stat); });
        report.append(stats);
        report.append(el('p', `${data.invoices.count} invoices · ${data.receipts.count} receipts · ${data.invoices.paid} paid, ${data.invoices.partial} partial, ${data.invoices.unpaid} unpaid.`, 'muted'));
        report.append(el('h3', 'Outstanding by age'), table(
            [['Age', r => r.bucket], ['Invoices', r => r.invoices], ['Outstanding', r => money(r.outstandingMinor)]],
            data.aging.filter(r => r.invoices > 0), 'No unpaid balances in this window.'));
        report.append(el('h3', 'Receipts by method'), table(
            [['Method', r => r.method], ['Receipts', r => r.count], ['Collected', r => money(r.totalMinor)]],
            data.methods, 'No receipts recorded in this window.'));
        report.append(el('h3', 'Monthly issued and collected'), table(
            [['Month', r => r.month], ['Invoices', r => r.invoices], ['Invoiced', r => money(r.invoicedMinor)], ['Collected', r => money(r.collectedMinor)], ['Credited', r => money(r.creditedMinor)]],
            data.monthly, 'No invoices issued in this window.'));
        const exports = panel('CSV exports', 'Download the same window as a UTF-8 CSV with a header row. Amounts are in Kenyan shillings. These files are for your own reconciliation; they contain no credentials or network configuration.');
        [['invoices', 'Invoices', 'invoices'], ['receipts', 'Receipts', 'receipts'], ['payments', 'Payment transactions', 'payments'], ['reversals', 'Reversals', 'reversals'], ['credit_notes', 'Credit notes', 'credit-notes']].forEach(([type, label, file]) => {
            exports.append(button(label + ' CSV', async () => {
                try {
                    notice('Preparing ' + label.toLowerCase() + ' export…');
                    await download('/reports/export?type=' + type + querySuffix, 'webcom-' + file + '-' + data.range.from + '-to-' + data.range.to + '.csv');
                    notice(label + ' export downloaded.');
                } catch (err) { notice(err.message, true); }
            }, true));
        });
        const content = el('div');
        content.append(report);
        if (sessionRole !== 'ISP_STAFF' || sessionPermissions.includes('reports.export')) content.append(exports);
        return content;
    }
    async function load() {
        if (!token) return;
        if (noAccess) {
            $('page-title').textContent = 'Workspace access';
            $('content').replaceChildren(panel('No workspace access', 'No actions have been granted to this staff account yet. Ask your ISP administrator to enable the permissions you need in Staff & permissions.'));
            return;
        }
        const currentEpoch = ++epoch; notice(''); $('page-title').textContent = titles[view]; $('content').setAttribute('aria-busy', 'true');
        document.querySelectorAll('[data-view]').forEach(b => { if (b.dataset.view === view) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
        $('content').replaceChildren(el('p', 'Loading records...', 'muted'));
        try {
            if (platformMode) { const content = await platformContent(); if (currentEpoch === epoch) $('content').replaceChildren(content); return; }
            if (view === 'billing') { await billing(currentEpoch); return; }
            let content;
            if (view === 'reports') { content = await reportsContent(); }
            else if (view === 'customer-balances') { content = await customerBalancesContent(); }
            else if (view === 'expenses') { content = await expensesContent(); }
            else if (view === 'support-tickets') { content = await supportTicketsContent(); }
            else if (view === 'traffic-logs') { content = await trafficLogsContent(); }
            else if (view === 'staff') { content = await staffContent(); }
            else if (view === 'overview') {
                const [subs, plans, events] = await Promise.all([api('/subscribers?limit=200'), api('/plans'), api('/payment-events')]);
                content = el('div'); const stats = el('div', undefined, 'stats');
                [[subs.subscribers.length, 'Subscribers loaded (up to 200)'], [plans.plans.filter(p => p.is_active).length, 'Active service plans'], [events.events.length, 'Review events (latest 100)']].forEach(([n, text]) => { const stat = el('div', undefined, 'stat'); stat.append(el('strong', n), el('span', text)); stats.append(stat); });
                const p = panel('Start with a subscriber', 'Add a contact, create a service, then issue an invoice and record its payment.', button('Add subscriber', createSubscriber));
                p.append(el('p', 'Network activation and payment processing depend on your configured router, gateway and workers. This page does not infer their readiness.', 'muted'));
                const setup=await api('/setup-status'),checklist=panel('ISP setup','Saved configuration checklist. Connectivity must be checked separately.');
                [[setup.routers>0,'Register a router','network'],[setup.active_gateways.includes('MIKROTIK_ROUTER'),'Select the default Hotspot router','network'],[setup.active_gateways.some(g=>['MPESA_DARAJA','AIRTEL_MONEY'].includes(g)),'Configure payment credentials','gateways'],[setup.active_plans>0,'Create an active service plan','plans']].forEach(([done,label,target])=>checklist.append(button((done?'✓ ':'○ ')+label,()=>{view=target;load();},true)));
                checklist.append(el('p',setup.embedded_workers?'Embedded workers enabled. Check individual jobs for results.':'Embedded workers are disabled. Separate worker processes must be running to process payments and provisioning.'));
                content.append(stats, checklist, p);
            } else if (view === 'subscribers') {
                const data = await api('/subscribers?limit=50&offset=' + offset + (showArchived.subscribers ? '&include_archived=true' : ''));
                const mayWrite = sessionRole !== 'ISP_STAFF' || sessionPermissions.includes('subscribers.write');
                const actions = el('div', undefined, 'actions');
                if (mayWrite) actions.append(button('Onboard PPPoE subscriber', () => createSubscriber('PPPOE')), button('Add Hotspot subscriber', () => createSubscriber('HOTSPOT'), true));
                actions.append(archivedToggle('subscribers', load));
                content = panel('Customer directory', 'Select a subscriber to see their service records. Archived customers retain their financial and message history.', actions);
                content.append(table([['Reference', r => r.external_reference], ['Name', r => r.display_name], ['Phone', r => r.phone], ['Email', r => r.email || '-'], ['Status', r => r.archived_at ? badge('ARCHIVED') : badge('ACTIVE')], ['Actions', r => { const a = el('div', undefined, 'actions'); a.append(button('Open', () => subscriberDetail(r), true)); if (mayWrite) { if (r.archived_at) a.append(button('Restore', () => restoreRecord('Restore subscriber', 'Restoring returns the customer to normal lists. Their services stay archived until restored individually.', '/subscribers/' + r.id + '/restore', load, 'Subscriber restored.'), true)); else { a.append(button('Edit', () => editSubscriber(r), true), button('Archive / remove', () => archiveRecord('Archive or remove subscriber', 'A subscriber is physically deleted only when they have no services, receipts or message history. Otherwise the record is archived. Archive every service first. Type the customer reference or full name exactly to confirm.', '/subscribers/' + r.id, r.external_reference, result => result.deleted ? 'Subscriber deleted.' : 'Subscriber archived and hidden from normal lists.', load), true)); } } return a; }]], data.subscribers, 'No subscribers yet. Add your first customer.'), pager(data.subscribers.length));
            } else if (view === 'plans') {
                const data = await api('/plans' + (showArchived.plans ? '?include_archived=true' : ''));
                const actions = el('div', undefined, 'actions'); actions.append(button('Add Hotspot package', () => createPlan('HOTSPOT')), button('Add PPPoE plan', () => createPlan('PPPOE'), true), archivedToggle('plans', load));
                content = panel('Service catalogue', 'Hotspot packages are prepaid vouchers priced per minutes or hours with an optional data cap; PPPoE plans are recurring subscriptions priced per days or months. A plan used by a service or voucher is archived instead of deleted.', actions);
                content.append(table([['Type', r => badge(planTypeOf(r) === 'PPPOE' ? 'PPPOE' : 'HOTSPOT')], ['Name', r => r.plan_name], ['Price (KES)', r => r.price_kes], ['Rate', r => r.speed_limit_up_down], ['Duration', r => formatPlanDuration(r)], ['Data cap', r => planTypeOf(r) === 'PPPOE' ? '—' : formatDataCap(r.data_cap_bytes)], ['Validity', r=>r.validity_days?r.validity_days+' days':'Not set'], ['Bandwidth', r=>r.bandwidth_limit_kbps?r.bandwidth_limit_kbps+' kbps':'Not set'], ['Status', r => { const wrap = el('div', undefined, 'actions'); wrap.append(badge(r.is_active ? 'ACTIVE' : 'INACTIVE')); if (r.archived_at) wrap.append(badge('ARCHIVED')); return wrap; }], ['Actions', r => { const a = el('div', undefined, 'actions'); if (r.archived_at) a.append(button('Restore', () => restoreRecord('Restore plan', 'Restoring makes the plan active and available for new purchases again.', '/plans/' + r.id + '/restore', load, 'Plan restored.'), true)); else { a.append(button('Edit', () => editPlan(r), true), button('Archive / remove', () => archiveRecord('Archive or remove plan', 'A plan with services or voucher transactions is archived and made inactive. An unused plan is deleted. Issued invoices and purchased vouchers keep their terms. Type the plan name exactly to confirm.', '/plans/' + r.id, r.plan_name, result => result.deleted ? 'Plan deleted.' : 'Plan archived and made inactive.', load), true)); } return a; }]], data.plans, 'No service plans yet. Add a Hotspot package or a PPPoE plan.'));
            } else if (view === 'subscription') {
                const data=await api('/platform-subscription'); content=panel('Your software subscription','This is the invoice your ISP owes for use of the billing platform. It is separate from subscriber invoices. A late subscription makes this administrator workspace read-only; it never disconnects your subscribers.');
                content.append(el('p','Access: '+data.access_state+(data.subscription?.package_name?' · Package: '+data.subscription.package_name:' · No package assigned yet.')+' · Amount due: '+money(data.amount_due_minor)));
                if(data.notices?.length)content.append(el('p','Recorded dunning notices. Nothing is emailed from this screen.','muted'),table([['Stage',r=>badge(r.stage)],['Invoice',r=>'PL-'+r.invoice_number],['Due',r=>date(r.due_at)],['Recorded',r=>date(r.created_at)]],data.notices));
                content.append(table([['Invoice',r=>'PL-'+r.invoice_number],['Period',r=>date(r.period_start)+' to '+date(r.period_end)],['Base',r=>money(r.base_minor)],['Hotspot clients',r=>r.hotspot_clients+' × '+money(r.hotspot_rate_minor)],['PPPoE clients',r=>r.pppoe_clients+' × '+money(r.pppoe_rate_minor)],['Total',r=>money(r.total_minor)],['Due',r=>date(r.due_at)],['Status',r=>badge(r.status)]],data.invoices,'No software invoice has been issued yet.')); 
                if(data.invoices.some(r=>r.status==='UNPAID'||r.status==='PARTIAL'))content.append(button('Pay with M-Pesa',()=>modal('Pay software subscription','Enter the M-Pesa number that should receive the STK prompt. The exact outstanding invoice amount is used; it cannot be changed in the browser.',[field('phone','M-Pesa number','tel',{placeholder:'0712345678',autocomplete:'tel'})],d=>api('/platform-subscription/payment-intents','POST',d),'Send STK prompt')));
            } else if (view === 'cpe') {
                const data=await api('/cpe'+(showArchived.cpe?'?include_archived=true':'')), cpeActions=el('div',undefined,'actions'); cpeActions.append(archivedToggle('cpe',load)); content=panel('CPE management','Your platform owner keeps the CPE inventory and its TR-069/ACS management binding. Each CPE is assigned to one of your PPPoE services. Refresh and reboot commands are recorded and may wait until the CPE next contacts the ACS.',cpeActions);
                content.append(table([['CPE',r=>r.label],['Service',r=>el('code',r.service_id)],['Model',r=>[r.manufacturer,r.model].filter(Boolean).join(' ')||'—'],['TR-069 / ACS',r=>r.acs_binding_id?el('code',r.acs_device_id):el('span','No active binding','muted')],['Status',r=>r.archived_at?badge('ARCHIVED'):r.acs_binding_id?badge('MANAGED'):badge('INVENTORY')],['Last inform',r=>r.last_inform?new Date(r.last_inform).toLocaleString():'—'],['Actions',r=>{const a=el('div',undefined,'actions');if(r.archived_at)return el('span','Archived — map the CPE again to use it.','muted');if(!r.acs_binding_id)a.append(el('span','No active ACS binding.','muted'));else for(const action of ['REFRESH','REBOOT'])a.append(button(action==='REFRESH'?'Refresh data':'Request reboot',()=>modal(action==='REFRESH'?'Refresh CPE data':'Request CPE reboot',action==='REFRESH'?'GenieACS will refresh the CPE object now when possible, otherwise at its next inform.':'The CPE will reboot if GenieACS can reach it; otherwise the request remains queued until its next inform.',[reason()],d=>api('/cpe/'+r.id+'/actions','POST',{action,reason:d.reason}),action==='REFRESH'?'Refresh data':'Request reboot'),true));a.append(button('Archive / remove CPE',()=>archiveRecord('Archive or remove CPE','A CPE with ACS action history is archived together with its binding; otherwise its inventory record and ACS binding are deleted. Service, billing and payment records are untouched. The same device can be mapped again later.','/cpe/'+r.id,r.label,result=>result.archived?'CPE archived.':'CPE removed.',load,'DELETE','Remove','Type the CPE label, serial number, or ACS device ID exactly to confirm'),true));return a;}]],data.devices,'No CPE has been mapped to this ISP yet. Ask the platform owner to map it to a PPPoE service.'));
            } else if (view === 'fraud') {
                const data=await api('/fraud-alerts');content=panel('Fraud review','These alerts are signals from trusted RADIUS accounting, not automatic disconnections. Review the subscriber and session context before resolving an alert.');
                content.append(table([['Signal',r=>r.alert_type==='DEVICE_CONCURRENCY'?'Different devices active together':'Same PPPoE IP reported by two services'],['Subscriber',r=>r.display_name],['Service',r=>r.service_reference],['PPPoE user',r=>r.username||'—'],['Observed',r=>new Date(r.created_at).toLocaleString()],['State',r=>badge(r.status)],['Action',r=>r.status==='OPEN'?button('Resolve after review',()=>modal('Resolve fraud signal','This does not disconnect the subscriber or waive a billing balance. Record why this signal is expected or has been handled.',[reason()],d=>api('/fraud-alerts/'+r.id+'/resolve','POST',d),'Resolve alert'),true):(r.resolution_reason||'Resolved')]],data.alerts,'No fraud signals have been recorded. RADIUS must include Calling-Station-Id and Framed-IP-Address for full detection.'));
            } else if (view === 'transactions') {
                const data = await api('/transactions?limit=50&offset=' + offset); content = panel('Payment transactions', 'Provider observations and payment outcomes. No automatic financial adjustments are made here.');
                content.append(table([['Transaction ID', r => el('code', r.id)], ['Provider', r => r.provider], ['Phone', r => r.phone], ['KES', r => r.amount], ['Status', r => badge(r.status)], ['Date', r => date(r.created_at)]], data.transactions), pager(data.transactions.length));
            } else if (view === 'network') {
                content = await networkContent();
            } else if(view==='paybill') {
                content = await paybillContent();
            } else if (view === 'gateways') {
                content = await gatewayContent();
            } else {
                const data = await api('/payment-events?status=REVIEW'); content = panel('Events requiring review', 'Latest 100 exceptions. Use the reconciliation API workflow to investigate before resolving.');
                content.append(table([['Event ID', r => el('code', r.id)], ['Provider', r => r.provider], ['Status', r => badge(r.status)], ['Attempts', r => r.attempts], ['Last error', r => r.last_error || '-']], data.events));
            }
            if (currentEpoch === epoch) $('content').replaceChildren(content);
        } catch (err) { if (currentEpoch === epoch) { $('content').replaceChildren(el('p', 'Records could not be loaded. Use Refresh to try again.')); notice(err.message, true); } }
        finally {
            if (currentEpoch === epoch) {
                $('content').setAttribute('aria-busy', 'false');
                $('last-updated').textContent = 'Checked ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            }
        }
    }
    async function platformContent() {
        const [tenants, users, invitations, networks, packages] = await Promise.all([api('/tenants'), api('/users'), api('/invitations'),api('/portal-networks'),api('/subscription-packages')]);
        if (view === 'users') {
            const p = panel('Database-backed accounts', 'Each ISP administrator is bound to one tenant. Usernames are unique across the platform.', button('Invite ISP admin', () => {
                if (!tenants.tenants.length) return notice('Create an ISP first.', true);
                modal('Invite ISP administrator', 'Generate a one-time link. The administrator chooses their own username and password.', [field('tenant_id', 'ISP', 'select', { options: tenants.tenants.map(t => [t.id, t.name]) })], d => api('/users', 'POST', d), 'Create invitation');
            }));
            p.append(table([['Username', r => r.username], ['Role', r => r.role], ['ISP', r => tenants.tenants.find(t => t.id === r.tenant_id)?.name || 'Platform'], ['Status', r => badge(r.is_active ? 'ACTIVE' : 'DISABLED')], ['Account', r => r.role === 'ISP_ADMIN' ? button('Create recovery link', () => modal('Account recovery for ' + r.username, 'The administrator uses the one-time link to choose their own sign-in details. This does not reveal their current password.', [], () => api('/users/' + r.id + '/password', 'POST', {}), 'Create recovery link'), true) : 'Owner account']], users.users));
            const history=panel('Administrator invitations', 'Invitations are not emailed automatically. Create a link, copy it and send it privately. Showing latest 100.');
            history.append(table([['ISP',r=>r.tenant_name],['Administrator',r=>r.username||'New administrator'],['Status',r=>badge(r.status)],['Expires',r=>new Date(r.expires_at).toLocaleString()],['Link',r=>{
                if(!['PENDING','EXPIRED'].includes(r.status))return r.status==='ACCEPTED'?'Account created':'Link cancelled';
                const actions=el('div',undefined,'actions');
                if(invitationLinks.has(r.id)&&r.status==='PENDING')actions.append(button('Show / copy link',()=>showInvitation(invitationLinks.get(r.id)),true));
                actions.append(button('Replace link',()=>modal('Replace invitation for '+r.tenant_name,'The old link will stop working. A fresh one-time link will appear for you to copy and share.',[],()=>api('/invitations/'+r.id+'/replace','POST',{}),'Create replacement link'),true));
                actions.append(button('Cancel invitation',()=>modal('Cancel invitation','The administrator will no longer be able to use this link.',[],()=>api('/invitations/'+r.id+'/revoke','POST',{}),'Cancel invitation'),true));return actions;
            }]],invitations.invitations,'No ISP invitations yet. Click Invite ISP admin above.'));
            p.append(history); return p;
        }
        if (view === 'packages') {
            const p=panel('Software packages','Set the monthly base fee and per-active-client rates that your ISP customers will pay. Use whole Kenyan shillings because M-Pesa STK collection cannot charge cents. Pricing changes affect future invoices only; issued invoices preserve their captured prices.',button('Create package',()=>packageForm()));
            p.append(table([['Package',r=>r.name],['Monthly base',r=>money(r.monthly_base_minor)],['Hotspot / active client',r=>money(r.hotspot_client_minor)],['PPPoE / active client',r=>money(r.pppoe_client_minor)],['Grace',r=>r.grace_days+' days'],['Status',r=>badge(r.is_active?'ACTIVE':'INACTIVE')],['Action',r=>button('Edit',()=>packageForm(r),true)]],packages.packages,'No packages yet. Create the package you want to lease to ISPs.'));
            return p;
        }
        if (view === 'network-visibility') {
            if (!tenants.tenants.length) return panel('Network visibility','Onboard an ISP before viewing its subscriber and session health.');
            if (!tenants.tenants.some(t=>t.id===selectedTenantId)) selectedTenantId=tenants.tenants[0].id;
            const data=await api('/tenants/'+selectedTenantId+'/network-overview');
            const p=panel('ISP network visibility','Read-only cross-tenant health visibility for the software owner. It does not provide a subscriber disconnect action.');
            const label=el('label','ISP workspace'); const select=el('select'); tenants.tenants.forEach(t=>{const option=el('option',t.name);option.value=t.id;if(t.id===selectedTenantId)option.selected=true;select.append(option);});select.addEventListener('change',()=>{selectedTenantId=select.value;load();});label.append(select);p.append(label);
            const stats=el('div',undefined,'stats');[[data.counts.subscribers,'Registered subscribers'],[data.counts.active_hotspot_vouchers,'Active Hotspot vouchers'],[data.counts.active_pppoe_services,'Active PPPoE services'],[data.counts.live_pppoe_sessions,'Live PPPoE sessions']].forEach(([n,text])=>{const stat=el('div',undefined,'stat');stat.append(el('strong',n),el('span',text));stats.append(stat);});p.append(stats);
            p.append(el('h3','Current PPPoE sessions'));
            p.append(table([['Subscriber',r=>r.display_name],['Service',r=>r.service_reference],['PPPoE user',r=>r.username],['IP address',r=>r.framed_ip||'—'],['Router',r=>r.router_name],['Connected',r=>new Date(r.started_at).toLocaleString()],['Last accounting',r=>new Date(r.last_event_at).toLocaleString()]],data.sessions,'No live PPPoE sessions have reported within the last 10 minutes.'));
            return p;
        }
        if (view === 'acs') {
            const [connection, devices]=await Promise.all([api('/acs/connection'),api('/cpe')]);
            const p=panel('Self-hosted GenieACS','The platform owns the TR-069/ACS management channel. CPE inventory is stored separately from that binding: map each verified device to exactly one ISP PPPoE service. ISP administrators receive only their assigned CPEs and never the GenieACS credential.',button(connection.connection.is_active?'Edit ACS connection':'Configure GenieACS',()=>modal('Platform GenieACS NBI','Use the HTTPS address of your reverse-proxied GenieACS NBI endpoint. Do not expose the GenieACS UI or NBI directly to ISP administrators.',[field('base_url','GenieACS NBI HTTPS URL','url',{value:connection.connection.base_url||'https://acs.example.com'}),field('username','NBI username','text',{value:connection.connection.username||''}),field('password','NBI password','password',{autocomplete:'new-password'}),field('is_active','Connection status','select',{options:[['true','Active'],['false','Disabled']]})],d=>api('/acs/connection','PUT',{...d,is_active:d.is_active==='true'}))));
            p.append(el('p',connection.connection.is_active?'ACS connection is active. Test it before mapping CPEs.':'ACS connection is not active. Configure the NBI endpoint before mapping CPEs.'));
            if(connection.connection.is_active)p.append(button('Test ACS connection',async()=>{const result=await api('/acs/connection/test','POST',{});notice(result.reachable?'GenieACS NBI connection check passed.':result.error,!result.reachable);},true));
            const assignment=panel('CPE assignment','Only the platform owner can create a CPE inventory record and its ACS binding for an ISP PPPoE service. This is the tenant boundary for remote management.');
            assignment.append(table([['ISP',r=>r.name],['Action',r=>button('Map CPE',()=>mapCpe(r),true)]],tenants.tenants,'No ISP workspaces yet.'));
            const inventory=panel('CPE inventory and ACS bindings','The physical CPE inventory is stored separately from the TR-069/ACS binding. Device identity is refreshed from GenieACS when first mapped; commands remain tenant-scoped and audited.');
            inventory.append(table([['ISP',r=>r.tenant_name],['Label',r=>r.label],['TR-069 / ACS binding',r=>r.acs_binding_id?el('code',r.acs_device_id):el('span','No active binding','muted')],['Model',r=>[r.manufacturer,r.model].filter(Boolean).join(' ')||'—'],['Last inform',r=>r.last_inform?new Date(r.last_inform).toLocaleString():'—']],devices.devices,'No CPE devices are mapped yet.'));
            const content=el('div');content.append(p,assignment,inventory);return content;
        }
        if (view === 'collection') {
            const data=await api('/payment-gateway'); const gateway=data.gateway;
            const p=panel('Platform M-Pesa collection','This is your own Daraja account for receiving software-subscription payments from ISPs. It is isolated from every ISP’s subscriber-payment credentials.',button(gateway.is_active?'Edit M-Pesa collection':'Configure M-Pesa collection',()=>modal('Platform M-Pesa collection','Use the HTTPS callback URL exactly as shown. The consumer secret and passkey are encrypted at rest and are never returned to this screen after saving.',[field('consumer_key','Consumer key','text',{value:gateway.configuration.consumer_key||''}),field('consumer_secret','Consumer secret','password',{autocomplete:'new-password'}),field('shortcode','PayBill / shortcode','text',{value:gateway.configuration.shortcode||'',pattern:'[0-9]{1,20}'}),field('passkey','STK passkey','password',{autocomplete:'new-password'}),field('callback_url','Daraja callback URL','url',{value:gateway.configuration.callback_url||'https://billing.example.com/webhooks/platform/mpesa'}),field('environment','Daraja environment','select',{options:[['sandbox','Sandbox'],['production','Production']]}),field('is_active','Collection status','select',{options:[['true','Active — ISPs can pay'],['false','Disabled']]})],d=>{const {is_active,...credentials}=d;return api('/payment-gateway','PUT',{is_active:is_active==='true',credentials});})));
            p.append(el('p',gateway.is_active?'Collection is active. ISP administrators can request an STK prompt only for the exact outstanding platform invoice.':'Collection is not active. Configure a dedicated platform PayBill/STK account before ISPs can pay.'));
            p.append(el('p','Callback path: /webhooks/platform/mpesa. Before production, configure MPESA_TRUSTED_IPS and network-level allowlisting for Safaricom callback sources.','muted'));
            return p;
        }
        if (view === 'platform-billing') {
            const summaries=await Promise.all(tenants.tenants.map(async tenant=>({tenant,summary:await api('/tenants/'+tenant.id+'/subscription')})));
            const p=panel('ISP software billing','Assign an editable package to issue its first monthly invoice using the captured active client counts. The billing worker issues each following cycle. Once grace ends, only the ISP administration workspace becomes read-only; subscriber service stays online.');
            p.append(table([['ISP',r=>r.tenant.name],['Package',r=>r.summary.subscription?.package_name||'Not assigned'],['Access',r=>badge(r.summary.access_state)],['Outstanding',r=>money(r.summary.amount_due_minor)],['Latest invoice',r=>r.summary.invoices[0]?'PL-'+r.summary.invoices[0].invoice_number+' · '+badge(r.summary.invoices[0].status):'—'],['Actions',r=>{const a=el('div',undefined,'actions');a.append(button('Assign package',()=>{if(!packages.packages.filter(x=>x.is_active).length)return notice('Create an active software package first.',true);modal('Assign package to '+r.tenant.name,'This begins a new monthly period and immediately captures its first invoice. You can only assign active packages.',[field('package_id','Software package','select',{options:packages.packages.filter(x=>x.is_active).map(x=>[x.id,x.name])})],d=>api('/tenants/'+r.tenant.id+'/subscription','PUT',d));},true),button('Issue current invoice',()=>modal('Issue invoice for '+r.tenant.name,'Use this only if no invoice has been issued for the current period. It captures current client counts and cannot be recalculated later.',[],()=>api('/tenants/'+r.tenant.id+'/subscription/invoices','POST',{}),'Issue invoice'),true));return a;}]],summaries,'No ISP workspaces yet.'));
            return p;
        }
        if (view === 'notifications') {
            if (!tenants.tenants.length) return panel('Notifications','Onboard an ISP before configuring dunning contacts.');
            if (!tenants.tenants.some(t=>t.id===selectedTenantId)) selectedTenantId=tenants.tenants[0].id;
            const [contacts,outbox,gatewayData,whatsAppData]=await Promise.all([api('/tenants/'+selectedTenantId+'/notification-contacts'),api('/notification-outbox?tenant_id='+encodeURIComponent(selectedTenantId)),api('/notification-gateway'),api('/whatsapp-gateway')]);
            const gateway=gatewayData.gateway;
            const whatsApp=whatsAppData.gateway;
            const p=panel('Dunning contacts','Add the approved business contacts for platform-subscription reminders. The billing worker queues one message per unpaid-invoice stage and contact. SMS is submitted only after you activate your own Africa’s Talking credentials.',button('Add contact',()=>modal('Add dunning contact','This contact will receive due-soon, grace-period, and overdue reminders for the selected ISP. Ensure the ISP has consented to receive these business notices.',[field('channel','Channel','select',{options:[['SMS','SMS'],['WHATSAPP','WhatsApp (queued until configured)'],['EMAIL','Email (queued until configured)']]}),field('destination','Phone number or email','text',{maxLength:254,placeholder:'0712345678 or accounts@example.co.ke'})],d=>api('/tenants/'+selectedTenantId+'/notification-contacts','POST',d))));
            p.append(button(gateway.is_active?'Edit Africa’s Talking SMS':'Configure Africa’s Talking SMS',()=>modal('Africa’s Talking SMS','Your API key is encrypted at rest. Use sandbox for a safe provider test; production requires your approved sender ID and funded Africa’s Talking application.',[field('username','Africa’s Talking username','text',{value:gateway.configuration.username||'',maxLength:100}),field('api_key','API key','password',{autocomplete:'new-password'}),field('sender_id','Registered sender ID (optional in sandbox)','text',{value:gateway.configuration.sender_id||'',maxLength:30}),field('environment','Environment','select',{options:[['sandbox','Sandbox'],['production','Production']]}),field('is_active','SMS delivery','select',{options:[['false','Disabled — queue only'],['true','Active — worker submits SMS']]})],d=>{const {is_active,...credentials}=d;return api('/notification-gateway','PUT',{is_active:is_active==='true',credentials});}),true));
            p.append(el('p',gateway.is_active?'Africa’s Talking SMS is active. Start the notification worker to submit queued SMS messages.':'SMS delivery is disabled. Contacts and messages can be queued safely without sending.', 'muted'));
            p.append(button(whatsApp.is_active?'Edit WhatsApp Cloud API':'Configure WhatsApp Cloud API',()=>modal('WhatsApp Cloud API','WhatsApp reminder delivery is template-only. Create and approve a template in Meta with four text body variables: ISP name, invoice number, due date, and billing stage. The access token is encrypted at rest.',[field('api_base_url','Graph API base URL','url',{value:whatsApp.configuration.api_base_url||'https://graph.facebook.com/vNN.N'}),field('phone_number_id','WhatsApp phone-number ID','text',{value:whatsApp.configuration.phone_number_id||'',pattern:'[0-9]{5,64}'}),field('access_token','Permanent or system-user access token','password',{autocomplete:'new-password'}),field('template_name','Approved template name','text',{value:whatsApp.configuration.template_name||'',pattern:'[a-z0-9_]+'}),field('template_language','Template language code','text',{value:whatsApp.configuration.template_language||'en'}),field('is_active','WhatsApp delivery','select',{options:[['false','Disabled — queue only'],['true','Active — worker submits templates']]})],d=>{const {is_active,...credentials}=d;return api('/whatsapp-gateway','PUT',{is_active:is_active==='true',credentials});}),true));
            p.append(el('p',whatsApp.is_active?'WhatsApp Cloud API is active. Start the WhatsApp worker to submit queued template messages.':'WhatsApp delivery is disabled. Add contacts and review the queue before activating a Meta-approved template.','muted'));
            const selectLabel=el('label','ISP workspace');const select=el('select');tenants.tenants.forEach(t=>{const o=el('option',t.name);o.value=t.id;if(t.id===selectedTenantId)o.selected=true;select.append(o);});select.addEventListener('change',()=>{selectedTenantId=select.value;load();});selectLabel.append(select);p.append(selectLabel);
            p.append(table([['Channel',r=>r.channel],['Destination',r=>r.destination],['Status',r=>badge(r.is_active?'ACTIVE':'DISABLED')],['Action',r=>button(r.is_active?'Disable':'Enable',async()=>{try{await api('/tenants/'+selectedTenantId+'/notification-contacts/'+r.id,'PATCH',{is_active:!r.is_active});await load();notice('Contact status updated.');}catch(err){notice(err.message,true);}},true)]],contacts.contacts,'No dunning contacts. Add an approved recipient before messages can be queued.'));
            const history=panel('Queued delivery audit','SMS and WhatsApp change from Queued to Sent after the provider accepts them. “Sent” is provider acceptance, not delivery proof; delivery receipts are a later integration.');
            history.append(table([['Stage',r=>badge(r.stage)],['Invoice',r=>'PL-'+r.invoice_number],['Channel',r=>r.channel],['Recipient',r=>r.recipient],['Status',r=>badge(r.status)],['Queued',r=>new Date(r.created_at).toLocaleString()]],outbox.messages,'No messages have been queued for this ISP.'));
            const content=el('div');content.append(p,history);return content;
        }
        const p = panel('ISP tenants', 'Each ISP has an isolated billing workspace. Platform access does not grant access to their subscriber records.', button('Onboard ISP', () => {
            modal('Onboard an ISP', 'Creates the workspace and a one-time invitation. The ISP administrator chooses their own username and password.', [field('name', 'ISP business name', 'text', { maxLength: 200 }), field('slug', 'Portal identifier (lowercase)', 'text', { pattern: '[a-z0-9][a-z0-9-]{1,62}', placeholder: 'example-isp' })], d => api('/tenants', 'POST', d), 'Create ISP & invitation');
        }));
        p.append(el('p','Automatic PPPoE renewal uses a private VPN with subscriber source IPs preserved. Assign one unique, non-overlapping routed range per ISP. Configure RADIUS accounting and send customers to /renew/; the detected connection supplies the ISP and package.'));
        p.append(table([['Invite administrator', r => button('Create invitation',()=>modal('Invite administrator for '+r.name,'The new link is shown to you. Copy and share it; no email is sent automatically.',[],()=>api('/users','POST',{tenant_id:r.id}),'Create invitation'),true)], ['Routed renewal network',r=>button(networks.networks.find(n=>n.tenant_id===r.id)?.network||'Configure VPN range',()=>modal('Renewal network for '+r.name,'The billing server must see each subscriber’s actual PPPoE IP over a private VPN, without NAT or a reverse proxy on this path. Never use the router WAN/NAT address. This range must be unique across ISPs.',[field('network','Routed PPPoE source network (CIDR)','text',{placeholder:'10.20.0.0/16',value:networks.networks.find(n=>n.tenant_id===r.id)?.network||''}),field('routed_source_confirmed','Network path verified','select',{options:[['false','Select after verifying VPN routing and source addresses'],['true','Verified: subscriber IPs reach the server unchanged']]}),reason()],d=>api('/tenants/'+r.id+'/portal-network','PUT',{...d,routed_source_confirmed:d.routed_source_confirmed==='true'})),true)], ['Live users',r=>button('View network',()=>{selectedTenantId=r.id;view='network-visibility';load();},true)], ['ISP', r => r.name], ['Identifier', r => r.slug], ['Access', r => { const wrap = el('div', undefined, 'actions'); wrap.append(badge(r.status)); if (r.manual_hold) wrap.append(badge('MANUAL')); if (r.admin_disabled) wrap.append(badge('ADMIN')); return wrap; }], ['Subscriber portal', r => { const a = el('a', 'Open portal'); a.href = '/login.html?isp=' + encodeURIComponent(r.slug); return a; }], ['Account access', r => { const a = el('div', undefined, 'actions'); a.append(button(r.manual_hold ? 'Clear manual hold' : 'Manual hold', () => modal(r.manual_hold ? 'Clear manual hold for ' + r.name : 'Manual hold for ' + r.name, 'A manual hold suspends ISP sign-in and removes this ISP from worker passes. It does not disconnect subscribers. Clearing it leaves an administrative disable in place.', [reason()], d => api('/tenants/' + r.id, 'PATCH', { status: r.manual_hold ? 'ACTIVE' : 'SUSPENDED', reason: d.reason }), 'Save hold'), true)); a.append(button(r.admin_disabled ? 'Clear admin disable' : 'Admin disable', () => modal(r.admin_disabled ? 'Clear admin disable for ' + r.name : 'Admin disable for ' + r.name, 'An administrative disable is separate from a manual hold and from an unpaid software invoice. Invoice arrears only make the ISP workspace read-only and do not stop workers.', [reason()], d => api('/tenants/' + r.id, 'PATCH', { restriction: 'ADMIN', enabled: !r.admin_disabled, reason: d.reason }), 'Save disable'), true)); return a; }]], tenants.tenants));
        if (view === 'overview') {
            const content = el('div'), stats = el('div', undefined, 'stats');
            [[tenants.tenants.length, 'ISP workspaces'], [tenants.tenants.filter(t => t.status === 'ACTIVE').length, 'Active ISP accounts'], [users.users.filter(u => u.role === 'ISP_ADMIN').length, 'ISP administrators']].forEach(([n, text]) => { const stat = el('div', undefined, 'stat'); stat.append(el('strong', n), el('span', text)); stats.append(stat); });
            content.append(stats, p); return content;
        }
        return p;
    }
    $('login-form').addEventListener('submit', async event => {
        event.preventDefault(); const submit = event.submitter || event.target.querySelector('button[type="submit"]'); if (submit) submit.disabled = true; $('login-error').textContent = '';
        try {
            const data = await api('/login', 'POST', Object.fromEntries(new FormData(event.target)));
            token = data.token;
            const identity = await api('/me');
            const user = identity.user || {};
            sessionRole = user.role || '';
            sessionPermissions = Array.isArray(user.permissions) ? user.permissions : [];
            sessionCapabilities = Array.isArray(identity.capabilities) ? identity.capabilities : [];
            applyNavPermissions();
            const username = user.sub || user.username || '';
            $('context').textContent = identity.tenant?.name || (platformMode ? 'Software owner workspace' : 'ISP administration');
            $('user-name').textContent = username;
            $('user-name').title = username;
            $('user-role').textContent = user.role === 'SUPER_ADMIN' ? 'Platform owner' : user.role === 'ISP_STAFF' ? 'ISP staff' : 'ISP administrator';
            $('user-initials').textContent = initials(username);
            if (identity.tenant) document.querySelectorAll('a[href^="/login.html"]').forEach(a => { a.href = '/login.html?isp=' + encodeURIComponent(identity.tenant.slug); });
            event.target.reset();
            $('login-screen').hidden = true; $('workspace').hidden = false;
            const available = [...document.querySelectorAll('[data-view]')].filter(b => !b.hidden).map(b => b.dataset.view);
            noAccess = sessionRole === 'ISP_STAFF' && available.length === 0;
            view = noAccess ? 'overview' : available.includes('overview') ? 'overview' : available[0];
            offset = 0;
            await load();
            window.scrollTo(0, 0);
            $('main').focus();
        }
        catch (err) { $('login-error').textContent = err.message; } finally { submit.disabled = false; }
    });
    document.querySelectorAll('[data-view]').forEach(b => b.addEventListener('click', () => {
        const wasNavOpen = document.body.classList.contains('nav-open');
        view = b.dataset.view; offset = 0; load();
        if (wasNavOpen) { setNavOpen(false, false); $('page-title').focus(); }
    }));
    $('change-password').addEventListener('click', () => modal('Change your password', 'You will need to sign in again after saving.', [field('current_password', 'Current password', 'password', { autocomplete: 'current-password' }), field('password', 'New password', 'password', { minLength: 12, maxLength: 72, autocomplete: 'new-password' })], async d => { await api('/password', 'POST', d); logout('Password changed. Sign in again.'); }, 'Change password'));
    $('close-invitation').addEventListener('click',()=>$('invitation-dialog').close());
    $('copy-invitation').addEventListener('click',async()=>{
        try{await navigator.clipboard.writeText($('invitation-link').value);$('copy-status').textContent='Link copied. Send it privately to the intended administrator.';}
        catch(_err){$('invitation-link').focus();$('invitation-link').select();$('copy-status').textContent='Press Ctrl+C (or Copy on your device) to copy the selected link.';}
    });
    $('logout').addEventListener('click', () => logout()); $('refresh').addEventListener('click', () => load());
    $('close-dialog').addEventListener('click', () => $('form-dialog').close()); $('form-dialog').addEventListener('cancel', e => { if (saving) e.preventDefault(); });

    // Mobile navigation: off-canvas drawer with focus handling.
    const mobileNav = window.matchMedia('(max-width: 1024px)');
    let navReturnFocus = null;
    function syncNavState() {
        const closedOnMobile = mobileNav.matches && !document.body.classList.contains('nav-open');
        const nav = $('side-nav');
        if (!nav) return;
        nav.inert = closedOnMobile;
        if (closedOnMobile) nav.setAttribute('aria-hidden', 'true');
        else nav.removeAttribute('aria-hidden');
    }
    function setNavOpen(open, restoreFocus = true) {
        if (open === document.body.classList.contains('nav-open')) return;
        const toggle = $('nav-toggle');
        if (open) {
            navReturnFocus = document.activeElement;
            document.body.classList.add('nav-open');
            if (toggle) toggle.setAttribute('aria-expanded', 'true');
            syncNavState();
            const first = document.querySelector('#side-nav nav button');
            if (first) first.focus();
        } else {
            document.body.classList.remove('nav-open');
            if (toggle) toggle.setAttribute('aria-expanded', 'false');
            syncNavState();
            const target = navReturnFocus && document.getElementById('side-nav').contains(navReturnFocus) ? toggle : navReturnFocus;
            if (restoreFocus && target && typeof target.focus === 'function') target.focus();
            navReturnFocus = null;
        }
    }
    if ($('nav-toggle')) {
        $('nav-toggle').addEventListener('click', () => setNavOpen(!document.body.classList.contains('nav-open')));
        const scrim = document.querySelector('.nav-scrim');
        if (scrim) scrim.addEventListener('click', () => setNavOpen(false));
        document.addEventListener('keydown', event => {
            if (!document.body.classList.contains('nav-open')) return;
            if (event.key === 'Escape') { event.preventDefault(); setNavOpen(false); return; }
            if (event.key !== 'Tab') return;
            const focusable = [...document.querySelectorAll('#side-nav a[href], #side-nav button:not([disabled])')].filter(node => node.getClientRects().length > 0);
            if (!focusable.length) return;
            const first = focusable[0], last = focusable[focusable.length - 1];
            if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
            else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
        });
        const onViewportChange = event => { if (!event.matches) setNavOpen(false, false); syncNavState(); };
        if (mobileNav.addEventListener) mobileNav.addEventListener('change', onViewportChange);
        else if (mobileNav.addListener) mobileNav.addListener(onViewportChange);
    }
    syncNavState();

    const passwordToggle = $('toggle-password');
    if (passwordToggle) {
        const passwordInput = $('login-password') || $('login-form').elements.password;
        passwordToggle.addEventListener('click', () => {
            const show = passwordInput.type === 'password';
            passwordInput.type = show ? 'text' : 'password';
            passwordToggle.textContent = show ? 'Hide' : 'Show';
            passwordToggle.setAttribute('aria-pressed', String(show));
            passwordInput.focus();
        });
    }
})();
