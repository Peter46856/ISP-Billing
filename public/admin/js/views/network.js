import { api, download } from '../core/api.js';
import { badge, button, el, field, getLoader, panel, reason, table } from '../core/dom.js';
import { archivedToggle, archiveRecord, modal, notice, restoreRecord } from '../core/forms.js';
import { state } from '../core/state.js';

export async function downloadRouterScript(router) {
    try {
        notice('Preparing the router setup script…');
        const name = 'hotspot-billing-' + String(router.name || 'router').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) + '.rsc';
        await download('/routers/' + encodeURIComponent(router.id) + '/setup.rsc', name);
        notice('Setup script downloaded. Review it, replace the API password/source/portal placeholders, then import it. The saved router password is never included.');
    } catch (err) { notice(err.message, true); }
}

export function routerForm(row) {
    modal(row ? 'Edit router' : 'Add MikroTik router', 'RouterOS v7 REST over HTTPS with a trusted certificate is required. Saving registers settings; use Test connection separately. Leave an existing password blank to retain it.', [
        field('name', 'Router name', 'text', { value: row?.name || '', maxLength: 100 }),
        field('host', 'IPv4 address or DNS host', 'text', { value: row?.host || '', placeholder: 'router.example.com' }),
        field('port', 'HTTPS port', 'number', { value: row?.port || 443, min: 1, max: 65535, step: 1 }),
        field('api_username', 'Router API username', 'text', { value: row?.api_username || '' }),
        field('password', 'Router API password', 'password', { required: !row, autocomplete: 'new-password' }),
        ...(row ? [reason()] : []),
    ], d => api('/routers' + (row ? '/' + row.id : ''), row ? 'PATCH' : 'POST', { ...d, port: Number(d.port) }));
}

export async function checkConnection(route) {
    notice('Checking connection…');
    try {
        const result = await api(route, 'POST', {});
        notice(result.reachable ? 'Connection check passed' + (result.identity ? ': ' + result.identity : '.') : result.error, !result.reachable);
    } catch (err) { notice(err.message, true); }
}

export async function networkContent() {
    const [data, settings] = await Promise.all([
        api('/routers' + (state.showArchived.routers ? '?include_archived=true' : '')),
        api('/gateways'),
    ]);
    const selected = settings.gateways.find(g => g.provider_name === 'MIKROTIK_ROUTER' && g.is_active)?.configuration.nas_id;
    const headerActions = el('div', undefined, 'actions');
    headerActions.append(button('Add router', () => routerForm()), archivedToggle('routers', getLoader()));
    const p = panel('MikroTik routers', 'Register multiple PPPoE routers. Hotspot provisioning currently uses one selected default router per ISP. Setup script downloads a plan-aware RouterOS file you review and import; it never contains the saved router password.', headerActions);
    p.append(table([
        ['Name', r => r.name],
        ['HTTPS address', r => r.host + ':' + r.port],
        ['Hotspot default', r => r.id === selected ? 'Selected' : '—'],
        ['RADIUS', r => r.radius_enabled ? 'Bound to ' + r.radius_source_ip : 'Not bound'],
        ['Status', r => r.archived_at ? badge('ARCHIVED') : badge('ACTIVE')],
        ['Actions', r => {
            const a = el('div', undefined, 'actions');
            if (r.archived_at) {
                a.append(button('Restore', () => restoreRecord('Restore router', 'The router returns to normal lists. Test it and review its linked services before using it again.', '/routers/' + r.id + '/restore', getLoader(), 'Router restored.'), true));
                return a;
            }
            a.append(button('Edit', () => routerForm(r), true),
                button('Test connection', () => checkConnection('/routers/' + r.id + '/test'), true),
                button('Setup script', () => downloadRouterScript(r), true),
                button('Use for Hotspot', () => modal('Set default Hotspot router', 'Future Hotspot provisioning uses this router. Existing sessions are not migrated.', [reason()], d => api('/routers/' + r.id + '/hotspot', 'POST', d)), true));
            if (!r.radius_enabled) a.append(button('Bind RADIUS', () => modal('Bind RADIUS source', 'Requires a separately deployed FreeRADIUS bridge. Binding records the NAS source; it does not configure RouterOS or install FreeRADIUS.', [field('source_ip', 'NAS RADIUS source IPv4 address'), reason()], d => api('/routers/' + r.id + '/radius', 'POST', d)), true));
            a.append(button('Archive / remove', () => archiveRecord('Archive or remove router', 'A router linked to active services or selected as the default Hotspot router cannot be removed. A router with RADIUS history is archived; an unused router is deleted. Type the router name exactly to confirm.', '/routers/' + r.id, r.name, result => result.deleted ? 'Router deleted.' : 'Router archived and hidden from normal lists.', getLoader()), true));
            return a;
        }],
    ], data.routers));
    return p;
}

export async function trafficLogsContent() {
    const data = await api('/traffic-logs?limit=200');
    const p = panel('Traffic log', 'Storage only. These counters are mirrored from trusted RADIUS accounting for investigation and capacity planning. They are never rated, do not charge quotas and cannot change a subscriber balance.');
    p.append(table([
        ['Service', r => el('code', r.service_id)],
        ['Subscriber', r => el('code', r.subscriber_id)],
        ['Recorded', r => new Date(r.occurred_at).toLocaleString()],
        ['Bytes in', r => r.bytes_in],
        ['Bytes out', r => r.bytes_out],
    ], data.samples, 'No traffic samples recorded yet.'));
    return p;
}

export async function fraudContent() {
    const data = await api('/fraud-alerts');
    const content = panel('Fraud review', 'These alerts are signals from trusted RADIUS accounting, not automatic disconnections. Review the subscriber and session context before resolving an alert.');
    content.append(table([
        ['Signal', r => r.alert_type === 'DEVICE_CONCURRENCY' ? 'Different devices active together' : 'Same PPPoE IP reported by two services'],
        ['Subscriber', r => r.display_name],
        ['Service', r => r.service_reference],
        ['PPPoE user', r => r.username || '—'],
        ['Observed', r => new Date(r.created_at).toLocaleString()],
        ['State', r => badge(r.status)],
        ['Action', r => r.status === 'OPEN' ? button('Resolve after review', () => modal('Resolve fraud signal', 'This does not disconnect the subscriber or waive a billing balance. Record why this signal is expected or has been handled.', [reason()], d => api('/fraud-alerts/' + r.id + '/resolve', 'POST', d), 'Resolve alert'), true) : (r.resolution_reason || 'Resolved')],
    ], data.alerts, 'No fraud signals have been recorded. RADIUS must include Calling-Station-Id and Framed-IP-Address for full detection.'));
    return content;
}
