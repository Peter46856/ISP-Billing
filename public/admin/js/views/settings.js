import { api } from '../core/api.js';
import { badge, button, el, field, getLoader, panel, reason, table } from '../core/dom.js';
import { archiveRecord, modal } from '../core/forms.js';
import { state } from '../core/state.js';
import { checkConnection } from './network.js';

const mpesaProvider = provider => provider === 'MPESA_DARAJA';

export function gatewayForm(provider, row, slug) {
    const mpesa = provider === 'MPESA_DARAJA', sms = provider === 'AFRICAS_TALKING_SMS';
    const configuration = row?.configuration || {}, secrets = row?.configured_secrets || {};
    const secret = (name, label) => field(name, label + (secrets[name] ? ' (saved; blank keeps it)' : ''), 'password', { required: !secrets[name], autocomplete: 'new-password' });
    const fields = mpesa ? [
        field('environment', 'Daraja environment', 'select', { value: configuration.environment || 'sandbox', options: [['sandbox', 'Sandbox'], ['production', 'Production']] }),
        field('consumer_key', 'Consumer key', 'text', { value: configuration.consumer_key || '' }),
        secret('consumer_secret', 'Consumer secret'),
        field('shortcode', 'Business shortcode', 'text', { value: configuration.shortcode || '', pattern: '[0-9]{1,20}' }),
        secret('passkey', 'STK passkey'),
        field('callback_url', 'Public HTTPS callback URL', 'url', { value: configuration.callback_url || '', placeholder: 'https://billing.example.com/webhooks/' + slug + '/mpesa' }),
    ] : sms ? [
        field('environment', 'Environment', 'select', { value: configuration.environment || 'sandbox', options: [['sandbox', 'Sandbox'], ['production', 'Production']] }),
        field('username', 'Africa\'s Talking username', 'text', { value: configuration.username || '', maxLength: 100 }),
        secret('api_key', 'API key'),
        field('sender_id', 'Registered sender ID (optional in sandbox)', 'text', { value: configuration.sender_id || '', maxLength: 30 }),
    ] : [
        field('base_url', 'Aggregator API base URL', 'url', { value: configuration.base_url || '' }),
        secret('api_key', 'API key'),
        secret('webhook_secret', 'Webhook signing secret'),
    ];
    const title = mpesa ? 'M-Pesa Daraja settings' : sms ? 'Africa\'s Talking SMS settings' : 'Aggregator adapter settings';
    const help = 'Credentials belong to this ISP and are encrypted at rest. Blank saved secrets are preserved. ' +
        (mpesa ? 'Saving does not initiate a payment. Use the public HTTPS callback route for this ISP.'
            : sms ? 'Invoice and reminder messages are queued only while this gateway is enabled. A failed SMS never changes an invoice or access decision.'
                : 'Saving does not initiate a payment. This is a generic aggregator adapter; confirm the provider implements the existing adapter contract before enabling.');
    modal(title, help, [
        ...fields,
        field('is_active', sms ? 'SMS delivery' : 'Enabled', 'select', { value: String(row?.is_active ?? true), options: [['true', 'Enabled'], ['false', 'Disabled']] }),
        reason(),
    ], d => {
        const { reason: _reason, is_active, ...credentials } = d;
        return api('/gateways/' + provider, 'PUT', { credentials, is_active: is_active === 'true', reason: _reason });
    });
}

export async function gatewayContent() {
    const [data, me] = await Promise.all([api('/gateways'), api('/me')]);
    const content = el('div');
    for (const [provider, label] of [
        ['MPESA_DARAJA', 'M-Pesa Daraja'],
        ['AIRTEL_MONEY', 'Aggregator adapter (AIRTEL_MONEY)'],
        ['AFRICAS_TALKING_SMS', 'Africa\'s Talking SMS'],
    ]) {
        const row = data.gateways.find(g => g.provider_name === provider);
        const sms = provider === 'AFRICAS_TALKING_SMS';
        const p = panel(label, 'Status: ' + (row ? (row.is_active ? 'Enabled' : 'Disabled') : 'Not configured'),
            button(row ? 'Edit settings' : 'Configure', () => gatewayForm(provider, row, me.tenant?.slug || 'default')));
        p.append(el('p', row ? 'Saved secrets: ' + (Object.keys(row.configured_secrets).filter(k => row.configured_secrets[k]).join(', ') || 'none')
            : sms ? 'Connect this ISP’s own Africa’s Talking account so subscribers receive invoice and reminder SMS.'
                : 'Add this ISP’s own payment credentials.'));
        if (sms) p.append(el('p', 'Enabling SMS does not send old invoices; only messages queued while the gateway was active are delivered. The notification worker must be running. Delivery failures remain visible in the subscriber message history.', 'muted'));
        if (mpesaProvider(provider)) {
            const slug = me.tenant?.slug || 'default';
            p.append(el('p', 'Subscriber renewal portal: ' + window.location.origin + '/renew/?isp=' + encodeURIComponent(slug)),
                el('p', 'Daraja C2B confirmation: https://YOUR-PUBLIC-HOST/webhooks/' + slug + '/mpesa/c2b/confirmation'),
                el('p', 'Daraja C2B validation: https://YOUR-PUBLIC-HOST/webhooks/' + slug + '/mpesa/c2b/validation'),
                el('p', 'Register these public HTTPS URLs in Daraja. C2B receipt ingestion requires the server and reverse proxy source-IP allowlist; local setup alone cannot receive live payments.'));
        }
        if (row) {
            const actions = el('div', undefined, 'actions');
            actions.append(button(row.is_active ? 'Disable' : 'Enable', () => modal(sms ? 'Change SMS delivery' : 'Change payment availability',
                sms ? 'This controls whether queued subscriber messages are submitted to Africa’s Talking. It does not delete queued or sent history.'
                    : 'This changes whether future payments can use this adapter.',
                [reason()], d => api('/gateways/' + provider, 'PUT', { credentials: {}, is_active: !row.is_active, reason: d.reason })), true));
            if (mpesaProvider(provider) && row.is_active) actions.append(button('Check OAuth credentials', () => checkConnection('/gateways/' + provider + '/test'), true));
            actions.append(button('Remove settings', () => archiveRecord('Remove gateway settings', 'This deletes the saved credentials and configuration for this provider. Issued invoices, subscriber messages and payment history are kept. The provider can be configured again later. Type the provider name exactly to confirm.', '/gateways/' + provider, provider, () => 'Gateway settings deleted.', getLoader(), 'DELETE', 'Remove settings'), true));
            p.append(actions);
        }
        content.append(p);
    }
    return content;
}

export async function staffContent() {
    const data = await api('/staff');
    const permissionLabel = value => value.replace(/\./g, ' · ').replace(/\b[a-z]/g, character => character.toUpperCase());
    const options = state.sessionCapabilities.map(value => [value, permissionLabel(value)]);
    const p = panel('ISP staff accounts', 'Staff accounts start with no access. Grant only the actions each person needs; ISP administrators keep full access and are managed by the platform owner.', button('Invite staff member', () => modal(
        'Invite staff member',
        'A one-time sign-in link will be shown for you to copy and share privately; nothing is emailed. Choose the permissions this person may use. They can be changed later.',
        [{ name: 'permissions', label: 'Allowed actions', type: 'checkboxes', options }],
        d => api('/staff', 'POST', { permissions: d.permissions }), 'Create invitation')));
    p.append(table([
        ['Username', r => r.username],
        ['Permissions', r => r.permissions.length ? r.permissions.map(permissionLabel).join(', ') : el('span', 'No access', 'muted')],
        ['Status', r => badge(r.is_active ? 'ACTIVE' : 'DISABLED')],
        ['Actions', r => {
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
        }],
    ], data.staff, 'No staff accounts yet. Invite a colleague to give them scoped access.'));
    return p;
}
