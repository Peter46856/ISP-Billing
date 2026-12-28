import { api } from '../core/api.js';
import { badge, button, el, field, getLoader, money, panel, reason, table } from '../core/dom.js';
import { modal, notice, showInvitation } from '../core/forms.js';
import { state } from '../core/state.js';

export function packageForm(row) {
    modal(row ? 'Edit software package' : 'Create software package', 'Amounts are in minor units: 10000 means KES 100.00. An ISP is charged the base fee plus the active Hotspot and PPPoE client counts captured when its invoice is issued.', [
        field('name', 'Package name', 'text', { value: row?.name || '', maxLength: 100 }),
        field('monthly_base_minor', 'Monthly base fee', 'number', { value: row?.monthly_base_minor || 0, min: 0, step: 1 }),
        field('hotspot_client_minor', 'Per active Hotspot client', 'number', { value: row?.hotspot_client_minor || 0, min: 0, step: 1 }),
        field('pppoe_client_minor', 'Per active PPPoE client', 'number', { value: row?.pppoe_client_minor || 0, min: 0, step: 1 }),
        field('grace_days', 'Grace days', 'number', { value: row?.grace_days ?? 7, min: 0, max: 90, step: 1 }),
        field('is_active', 'Available for assignment', 'select', { value: String(row?.is_active ?? true), options: [['true', 'Active'], ['false', 'Inactive']] }),
    ], d => api('/subscription-packages' + (row ? '/' + row.id : ''), row ? 'PATCH' : 'POST', {
        ...d,
        monthly_base_minor: Number(d.monthly_base_minor),
        hotspot_client_minor: Number(d.hotspot_client_minor),
        pppoe_client_minor: Number(d.pppoe_client_minor),
        grace_days: Number(d.grace_days),
        is_active: d.is_active === 'true',
    }));
}

export async function mapCpe(tenant) {
    try {
        const data = await api('/tenants/' + tenant.id + '/cpe-services');
        if (!data.services.length) return notice('This ISP has no active PPPoE services to map to a CPE.', true);
        modal('Map CPE for ' + tenant.name, 'The platform verifies the device in GenieACS before creating the CPE inventory record and its TR-069/ACS binding. A CPE can belong to only one active ISP service.', [
            field('service_id', 'PPPoE service', 'select', { options: data.services.map(s => [s.id, [s.service_reference, s.billing_account, s.display_name].filter(Boolean).join(' — ')]) }),
            field('acs_device_id', 'GenieACS device ID', 'text', { maxLength: 512, placeholder: 'e.g. OUI-ProductClass-Serial' }),
            field('label', 'CPE label', 'text', { maxLength: 200, placeholder: 'Customer router' }),
            reason(),
        ], d => api('/cpe', 'POST', { ...d, tenant_id: tenant.id }));
    } catch (err) { notice(err.message, true); }
}

export async function platformContent() {
    const [tenants, users, invitations, networks, packages] = await Promise.all([
        api('/tenants'), api('/users'), api('/invitations'), api('/portal-networks'), api('/subscription-packages'),
    ]);

    if (state.view === 'users') {
        const p = panel('Database-backed accounts', 'Each ISP administrator is bound to one tenant. Usernames are unique across the platform.', button('Invite ISP admin', () => {
            if (!tenants.tenants.length) return notice('Create an ISP first.', true);
            modal('Invite ISP administrator', 'Generate a one-time link. The administrator chooses their own username and password.', [field('tenant_id', 'ISP', 'select', { options: tenants.tenants.map(t => [t.id, t.name]) })], d => api('/users', 'POST', d), 'Create invitation');
        }));
        p.append(table([
            ['Username', r => r.username],
            ['Role', r => r.role],
            ['ISP', r => tenants.tenants.find(t => t.id === r.tenant_id)?.name || 'Platform'],
            ['Status', r => badge(r.is_active ? 'ACTIVE' : 'DISABLED')],
            ['Account', r => r.role === 'ISP_ADMIN' ? button('Create recovery link', () => modal('Account recovery for ' + r.username, 'The administrator uses the one-time link to choose their own sign-in details. This does not reveal their current password.', [], () => api('/users/' + r.id + '/password', 'POST', {}), 'Create recovery link'), true) : 'Owner account'],
        ], users.users));
        const history = panel('Administrator invitations', 'Invitations are not emailed automatically. Create a link, copy it and send it privately. Showing latest 100.');
        history.append(table([
            ['ISP', r => r.tenant_name],
            ['Administrator', r => r.username || 'New administrator'],
            ['Status', r => badge(r.status)],
            ['Expires', r => new Date(r.expires_at).toLocaleString()],
            ['Link', r => {
                if (!['PENDING', 'EXPIRED'].includes(r.status)) return r.status === 'ACCEPTED' ? 'Account created' : 'Link cancelled';
                const actions = el('div', undefined, 'actions');
                if (state.invitationLinks.has(r.id) && r.status === 'PENDING') actions.append(button('Show / copy link', () => showInvitation(state.invitationLinks.get(r.id)), true));
                actions.append(button('Replace link', () => modal('Replace invitation for ' + r.tenant_name, 'The old link will stop working. A fresh one-time link will appear for you to copy and share.', [], () => api('/invitations/' + r.id + '/replace', 'POST', {}), 'Create replacement link'), true));
                actions.append(button('Cancel invitation', () => modal('Cancel invitation', 'The administrator will no longer be able to use this link.', [], () => api('/invitations/' + r.id + '/revoke', 'POST', {}), 'Cancel invitation'), true));
                return actions;
            }],
        ], invitations.invitations, 'No ISP invitations yet. Click Invite ISP admin above.'));
        p.append(history);
        return p;
    }

    if (state.view === 'packages') {
        const p = panel('Software packages', 'Set the monthly base fee and per-active-client rates that your ISP customers will pay. Use whole Kenyan shillings because M-Pesa STK collection cannot charge cents. Pricing changes affect future invoices only; issued invoices preserve their captured prices.', button('Create package', () => packageForm()));
        p.append(table([
            ['Package', r => r.name],
            ['Monthly base', r => money(r.monthly_base_minor)],
            ['Hotspot / active client', r => money(r.hotspot_client_minor)],
            ['PPPoE / active client', r => money(r.pppoe_client_minor)],
            ['Grace', r => r.grace_days + ' days'],
            ['Status', r => badge(r.is_active ? 'ACTIVE' : 'INACTIVE')],
            ['Action', r => button('Edit', () => packageForm(r), true)],
        ], packages.packages, 'No packages yet. Create the package you want to lease to ISPs.'));
        return p;
    }

    if (state.view === 'network-visibility') {
        if (!tenants.tenants.length) return panel('Network visibility', 'Onboard an ISP before viewing its subscriber and session health.');
        if (!tenants.tenants.some(t => t.id === state.selectedTenantId)) state.selectedTenantId = tenants.tenants[0].id;
        const data = await api('/tenants/' + state.selectedTenantId + '/network-overview');
        const p = panel('ISP network visibility', 'Read-only cross-tenant health visibility for the software owner. It does not provide a subscriber disconnect action.');
        const label = el('label', 'ISP workspace'), select = el('select');
        tenants.tenants.forEach(t => {
            const option = el('option', t.name); option.value = t.id;
            if (t.id === state.selectedTenantId) option.selected = true;
            select.append(option);
        });
        select.addEventListener('change', () => { state.selectedTenantId = select.value; getLoader()(); });
        label.append(select); p.append(label);
        const stats = el('div', undefined, 'stats');
        [[data.counts.subscribers, 'Registered subscribers'],
         [data.counts.active_hotspot_vouchers, 'Active Hotspot vouchers'],
         [data.counts.active_pppoe_services, 'Active PPPoE services'],
         [data.counts.live_pppoe_sessions, 'Live PPPoE sessions']]
            .forEach(([n, text]) => {
                const stat = el('div', undefined, 'stat');
                stat.append(el('strong', n), el('span', text));
                stats.append(stat);
            });
        p.append(stats);
        p.append(el('h3', 'Current PPPoE sessions'));
        p.append(table([
            ['Subscriber', r => r.display_name], ['Service', r => r.service_reference], ['PPPoE user', r => r.username],
            ['IP address', r => r.framed_ip || '—'], ['Router', r => r.router_name],
            ['Connected', r => new Date(r.started_at).toLocaleString()],
            ['Last accounting', r => new Date(r.last_event_at).toLocaleString()],
        ], data.sessions, 'No live PPPoE sessions have reported within the last 10 minutes.'));
        return p;
    }

    if (state.view === 'acs') {
        const [connection, devices] = await Promise.all([api('/acs/connection'), api('/cpe')]);
        const p = panel('Self-hosted GenieACS', 'The platform owns the TR-069/ACS management channel. CPE inventory is stored separately from that binding: map each verified device to exactly one ISP PPPoE service. ISP administrators receive only their assigned CPEs and never the GenieACS credential.', button(connection.connection.is_active ? 'Edit ACS connection' : 'Configure GenieACS', () => modal('Platform GenieACS NBI', 'Use the HTTPS address of your reverse-proxied GenieACS NBI endpoint. Do not expose the GenieACS UI or NBI directly to ISP administrators.', [
            field('base_url', 'GenieACS NBI HTTPS URL', 'url', { value: connection.connection.base_url || 'https://acs.example.com' }),
            field('username', 'NBI username', 'text', { value: connection.connection.username || '' }),
            field('password', 'NBI password', 'password', { autocomplete: 'new-password' }),
            field('is_active', 'Connection status', 'select', { value: String(connection.connection.is_active), options: [['true', 'Active'], ['false', 'Disabled']] }),
        ], d => api('/acs/connection', 'PUT', { ...d, is_active: d.is_active === 'true' }))));
        p.append(el('p', connection.connection.is_active ? 'ACS connection is active. Test it before mapping CPEs.' : 'ACS connection is not active. Configure the NBI endpoint before mapping CPEs.'));
        if (connection.connection.is_active) p.append(button('Test ACS connection', async () => {
            const result = await api('/acs/connection/test', 'POST', {});
            notice(result.reachable ? 'GenieACS NBI connection check passed.' : result.error, !result.reachable);
        }, true));
        const assignment = panel('CPE assignment', 'Only the platform owner can create a CPE inventory record and its ACS binding for an ISP PPPoE service. This is the tenant boundary for remote management.');
        assignment.append(table([['ISP', r => r.name], ['Action', r => button('Map CPE', () => mapCpe(r), true)]], tenants.tenants, 'No ISP workspaces yet.'));
        const inventory = panel('CPE inventory and ACS bindings', 'The physical CPE inventory is stored separately from the TR-069/ACS binding. Device identity is refreshed from GenieACS when first mapped; commands remain tenant-scoped and audited.');
        inventory.append(table([
            ['ISP', r => r.tenant_name], ['Label', r => r.label],
            ['TR-069 / ACS binding', r => r.acs_binding_id ? el('code', r.acs_device_id) : el('span', 'No active binding', 'muted')],
            ['Model', r => [r.manufacturer, r.model].filter(Boolean).join(' ') || '—'],
            ['Last inform', r => r.last_inform ? new Date(r.last_inform).toLocaleString() : '—'],
        ], devices.devices, 'No CPE devices are mapped yet.'));
        const content = el('div'); content.append(p, assignment, inventory); return content;
    }

    if (state.view === 'collection') {
        const data = await api('/payment-gateway'); const gateway = data.gateway;
        const p = panel('Platform M-Pesa collection', 'This is your own Daraja account for receiving software-subscription payments from ISPs. It is isolated from every ISP’s subscriber-payment credentials.', button(gateway.is_active ? 'Edit M-Pesa collection' : 'Configure M-Pesa collection', () => modal('Platform M-Pesa collection', 'Use the HTTPS callback URL exactly as shown. The consumer secret and passkey are encrypted at rest and are never returned to this screen after saving.', [
            field('consumer_key', 'Consumer key', 'text', { value: gateway.configuration.consumer_key || '' }),
            field('consumer_secret', 'Consumer secret', 'password', { autocomplete: 'new-password' }),
            field('shortcode', 'PayBill / shortcode', 'text', { value: gateway.configuration.shortcode || '', pattern: '[0-9]{1,20}' }),
            field('passkey', 'STK passkey', 'password', { autocomplete: 'new-password' }),
            field('callback_url', 'Daraja callback URL', 'url', { value: gateway.configuration.callback_url || 'https://billing.example.com/webhooks/platform/mpesa' }),
            field('environment', 'Daraja environment', 'select', { value: gateway.configuration.environment || 'sandbox', options: [['sandbox', 'Sandbox'], ['production', 'Production']] }),
            field('is_active', 'Collection status', 'select', { value: String(gateway.is_active), options: [['true', 'Active — ISPs can pay'], ['false', 'Disabled']] }),
        ], d => {
            const { is_active, ...credentials } = d;
            return api('/payment-gateway', 'PUT', { is_active: is_active === 'true', credentials });
        })));
        p.append(el('p', gateway.is_active ? 'Collection is active. ISP administrators can request an STK prompt only for the exact outstanding platform invoice.' : 'Collection is not active. Configure a dedicated platform PayBill/STK account before ISPs can pay.'));
        p.append(el('p', 'Callback path: /webhooks/platform/mpesa. Before production, configure MPESA_TRUSTED_IPS and network-level allowlisting for Safaricom callback sources.', 'muted'));
        return p;
    }

    if (state.view === 'platform-billing') {
        const summaries = await Promise.all(tenants.tenants.map(async tenant => ({ tenant, summary: await api('/tenants/' + tenant.id + '/subscription') })));
        const p = panel('ISP software billing', 'Assign an editable package to issue its first monthly invoice using the captured active client counts. The billing worker issues each following cycle. Once grace ends, only the ISP administration workspace becomes read-only; subscriber service stays online.');
        p.append(table([
            ['ISP', r => r.tenant.name],
            ['Package', r => r.summary.subscription?.package_name || 'Not assigned'],
            ['Access', r => badge(r.summary.access_state)],
            ['Outstanding', r => money(r.summary.amount_due_minor)],
            ['Latest invoice', r => r.summary.invoices[0] ? 'PL-' + r.summary.invoices[0].invoice_number + ' · ' + badge(r.summary.invoices[0].status) : '—'],
            ['Actions', r => {
                const a = el('div', undefined, 'actions');
                a.append(button('Assign package', () => {
                    if (!packages.packages.filter(x => x.is_active).length) return notice('Create an active software package first.', true);
                    modal('Assign package to ' + r.tenant.name, 'This begins a new monthly period and immediately captures its first invoice. You can only assign active packages.', [field('package_id', 'Software package', 'select', { options: packages.packages.filter(x => x.is_active).map(x => [x.id, x.name]) })], d => api('/tenants/' + r.tenant.id + '/subscription', 'PUT', d));
                }, true), button('Issue current invoice', () => modal('Issue invoice for ' + r.tenant.name, 'Use this only if no invoice has been issued for the current period. It captures current client counts and cannot be recalculated later.', [], () => api('/tenants/' + r.tenant.id + '/subscription/invoices', 'POST', {}), 'Issue invoice'), true));
                return a;
            }],
        ], summaries, 'No ISP workspaces yet.'));
        return p;
    }

    if (state.view === 'notifications') {
        if (!tenants.tenants.length) return panel('Notifications', 'Onboard an ISP before configuring dunning contacts.');
        if (!tenants.tenants.some(t => t.id === state.selectedTenantId)) state.selectedTenantId = tenants.tenants[0].id;
        const [contacts, outbox, gatewayData, whatsAppData] = await Promise.all([
            api('/tenants/' + state.selectedTenantId + '/notification-contacts'),
            api('/notification-outbox?tenant_id=' + encodeURIComponent(state.selectedTenantId)),
            api('/notification-gateway'), api('/whatsapp-gateway'),
        ]);
        const gateway = gatewayData.gateway, whatsApp = whatsAppData.gateway;
        const p = panel('Dunning contacts', 'Add the approved business contacts for platform-subscription reminders. The billing worker queues one message per unpaid-invoice stage and contact. SMS is submitted only after you activate your own Africa’s Talking credentials.', button('Add contact', () => modal('Add dunning contact', 'This contact will receive due-soon, grace-period, and overdue reminders for the selected ISP. Ensure the ISP has consented to receive these business notices.', [
            field('channel', 'Channel', 'select', { options: [['SMS', 'SMS'], ['WHATSAPP', 'WhatsApp (queued until configured)'], ['EMAIL', 'Email (queued until configured)']] }),
            field('destination', 'Phone number or email', 'text', { maxLength: 254, placeholder: '0712345678 or accounts@example.co.ke' }),
        ], d => api('/tenants/' + state.selectedTenantId + '/notification-contacts', 'POST', d))));
        p.append(button(gateway.is_active ? 'Edit Africa’s Talking SMS' : 'Configure Africa’s Talking SMS', () => modal('Africa’s Talking SMS', 'Your API key is encrypted at rest. Use sandbox for a safe provider test; production requires your approved sender ID and funded Africa’s Talking application.', [
            field('username', 'Africa’s Talking username', 'text', { value: gateway.configuration.username || '', maxLength: 100 }),
            field('api_key', 'API key', 'password', { autocomplete: 'new-password' }),
            field('sender_id', 'Registered sender ID (optional in sandbox)', 'text', { value: gateway.configuration.sender_id || '', maxLength: 30 }),
            field('environment', 'Environment', 'select', { value: gateway.configuration.environment || 'sandbox', options: [['sandbox', 'Sandbox'], ['production', 'Production']] }),
            field('is_active', 'SMS delivery', 'select', { value: String(gateway.is_active), options: [['false', 'Disabled — queue only'], ['true', 'Active — worker submits SMS']] }),
        ], d => {
            const { is_active, ...credentials } = d;
            return api('/notification-gateway', 'PUT', { is_active: is_active === 'true', credentials });
        }), true));
        p.append(el('p', gateway.is_active ? 'Africa’s Talking SMS is active. Start the notification worker to submit queued SMS messages.' : 'SMS delivery is disabled. Contacts and messages can be queued safely without sending.', 'muted'));
        p.append(button(whatsApp.is_active ? 'Edit WhatsApp Cloud API' : 'Configure WhatsApp Cloud API', () => modal('WhatsApp Cloud API', 'WhatsApp reminder delivery is template-only. Create and approve a template in Meta with four text body variables: ISP name, invoice number, due date, and billing stage. The access token is encrypted at rest.', [
            field('api_base_url', 'Graph API base URL', 'url', { value: whatsApp.configuration.api_base_url || 'https://graph.facebook.com/vNN.N' }),
            field('phone_number_id', 'WhatsApp phone-number ID', 'text', { value: whatsApp.configuration.phone_number_id || '', pattern: '[0-9]{5,64}' }),
            field('access_token', 'Permanent or system-user access token', 'password', { autocomplete: 'new-password' }),
            field('template_name', 'Approved template name', 'text', { value: whatsApp.configuration.template_name || '', pattern: '[a-z0-9_]+' }),
            field('template_language', 'Template language code', 'text', { value: whatsApp.configuration.template_language || 'en' }),
            field('is_active', 'WhatsApp delivery', 'select', { value: String(whatsApp.is_active), options: [['false', 'Disabled — queue only'], ['true', 'Active — worker submits templates']] }),
        ], d => {
            const { is_active, ...credentials } = d;
            return api('/whatsapp-gateway', 'PUT', { is_active: is_active === 'true', credentials });
        }), true));
        p.append(el('p', whatsApp.is_active ? 'WhatsApp Cloud API is active. Start the WhatsApp worker to submit queued template messages.' : 'WhatsApp delivery is disabled. Add contacts and review the queue before activating a Meta-approved template.', 'muted'));
        const selectLabel = el('label', 'ISP workspace'), select = el('select');
        tenants.tenants.forEach(t => {
            const o = el('option', t.name); o.value = t.id;
            if (t.id === state.selectedTenantId) o.selected = true;
            select.append(o);
        });
        select.addEventListener('change', () => { state.selectedTenantId = select.value; getLoader()(); });
        selectLabel.append(select); p.append(selectLabel);
        p.append(table([
            ['Channel', r => r.channel], ['Destination', r => r.destination],
            ['Status', r => badge(r.is_active ? 'ACTIVE' : 'DISABLED')],
            ['Action', r => button(r.is_active ? 'Disable' : 'Enable', async () => {
                try {
                    await api('/tenants/' + state.selectedTenantId + '/notification-contacts/' + r.id, 'PATCH', { is_active: !r.is_active });
                    await getLoader()();
                    notice('Contact status updated.');
                } catch (err) { notice(err.message, true); }
            }, true)],
        ], contacts.contacts, 'No dunning contacts. Add an approved recipient before messages can be queued.'));
        const history = panel('Queued delivery audit', 'SMS and WhatsApp change from Queued to Sent after the provider accepts them. “Sent” is provider acceptance, not delivery proof; delivery receipts are a later integration.');
        history.append(table([
            ['Stage', r => badge(r.stage)], ['Invoice', r => 'PL-' + r.invoice_number], ['Channel', r => r.channel],
            ['Recipient', r => r.recipient], ['Status', r => badge(r.status)],
            ['Queued', r => new Date(r.created_at).toLocaleString()],
        ], outbox.messages, 'No messages have been queued for this ISP.'));
        const content = el('div'); content.append(p, history); return content;
    }

    const p = panel('ISP tenants', 'Each ISP has an isolated billing workspace. Platform access does not grant access to their subscriber records.', button('Onboard ISP', () => {
        modal('Onboard an ISP', 'Creates the workspace and a one-time invitation. The ISP administrator chooses their own username and password.', [
            field('name', 'ISP business name', 'text', { maxLength: 200 }),
            field('slug', 'Portal identifier (lowercase)', 'text', { pattern: '[a-z0-9][a-z0-9-]{1,62}', placeholder: 'example-isp' }),
        ], d => api('/tenants', 'POST', d), 'Create ISP & invitation');
    }));
    p.append(el('p', 'Automatic PPPoE renewal uses a private VPN with subscriber source IPs preserved. Assign one unique, non-overlapping routed range per ISP. Configure RADIUS accounting and send customers to /renew/; the detected connection supplies the ISP and package.'));
    p.append(table([
        ['Invite administrator', r => button('Create invitation', () => modal('Invite administrator for ' + r.name, 'The new link is shown to you. Copy and share it; no email is sent automatically.', [], () => api('/users', 'POST', { tenant_id: r.id }), 'Create invitation'), true)],
        ['Routed renewal network', r => button(networks.networks.find(n => n.tenant_id === r.id)?.network || 'Configure VPN range', () => modal('Renewal network for ' + r.name, 'The billing server must see each subscriber’s actual PPPoE IP over a private VPN, without NAT or a reverse proxy on this path. Never use the router WAN/NAT address. This range must be unique across ISPs.', [
            field('network', 'Routed PPPoE source network (CIDR)', 'text', { placeholder: '10.20.0.0/16', value: networks.networks.find(n => n.tenant_id === r.id)?.network || '' }),
            field('routed_source_confirmed', 'Network path verified', 'select', { options: [['false', 'Select after verifying VPN routing and source addresses'], ['true', 'Verified: subscriber IPs reach the server unchanged']] }),
            reason(),
        ], d => api('/tenants/' + r.id + '/portal-network', 'PUT', { ...d, routed_source_confirmed: d.routed_source_confirmed === 'true' })), true)],
        ['Live users', r => button('View network', () => { state.selectedTenantId = r.id; state.view = 'network-visibility'; getLoader()(); }, true)],
        ['ISP', r => r.name],
        ['Identifier', r => r.slug],
        ['Access', r => {
            const wrap = el('div', undefined, 'actions');
            wrap.append(badge(r.status));
            if (r.manual_hold) wrap.append(badge('MANUAL'));
            if (r.admin_disabled) wrap.append(badge('ADMIN'));
            return wrap;
        }],
        ['Subscriber portal', r => {
            const a = el('a', 'Open portal');
            a.href = '/login.html?isp=' + encodeURIComponent(r.slug);
            return a;
        }],
        ['Account access', r => {
            const a = el('div', undefined, 'actions');
            a.append(button(r.manual_hold ? 'Clear manual hold' : 'Manual hold', () => modal(r.manual_hold ? 'Clear manual hold for ' + r.name : 'Manual hold for ' + r.name, 'A manual hold suspends ISP sign-in and removes this ISP from worker passes. It does not disconnect subscribers. Clearing it leaves an administrative disable in place.', [reason()], d => api('/tenants/' + r.id, 'PATCH', { status: r.manual_hold ? 'ACTIVE' : 'SUSPENDED', reason: d.reason }), 'Save hold'), true));
            a.append(button(r.admin_disabled ? 'Clear admin disable' : 'Admin disable', () => modal(r.admin_disabled ? 'Clear admin disable for ' + r.name : 'Admin disable for ' + r.name, 'An administrative disable is separate from a manual hold and from an unpaid software invoice. Invoice arrears only make the ISP workspace read-only and do not stop workers.', [reason()], d => api('/tenants/' + r.id, 'PATCH', { restriction: 'ADMIN', enabled: !r.admin_disabled, reason: d.reason }), 'Save disable'), true));
            return a;
        }],
    ], tenants.tenants));
    if (state.view === 'overview') {
        const content = el('div'), stats = el('div', undefined, 'stats');
        [[tenants.tenants.length, 'ISP workspaces'],
         [tenants.tenants.filter(t => t.status === 'ACTIVE').length, 'Active ISP accounts'],
         [users.users.filter(u => u.role === 'ISP_ADMIN').length, 'ISP administrators']]
            .forEach(([n, text]) => {
                const stat = el('div', undefined, 'stat');
                stat.append(el('strong', n), el('span', text));
                stats.append(stat);
            });
        content.append(stats, p); return content;
    }
    return p;
}
