import { api } from '../core/api.js';
import { badge, button, el, getLoader, panel, reason, table } from '../core/dom.js';
import { archivedToggle, archiveRecord, modal } from '../core/forms.js';
import { state } from '../core/state.js';

export async function cpeContent() {
    const data = await api('/cpe' + (state.showArchived.cpe ? '?include_archived=true' : ''));
    const cpeActions = el('div', undefined, 'actions');
    cpeActions.append(archivedToggle('cpe', getLoader()));
    const content = panel('CPE management', 'Your platform owner keeps the CPE inventory and its TR-069/ACS management binding. Each CPE is assigned to one of your PPPoE services. Refresh and reboot commands are recorded and may wait until the CPE next contacts the ACS.', cpeActions);
    content.append(table([
        ['CPE', r => r.label],
        ['Service', r => el('code', r.service_id)],
        ['Model', r => [r.manufacturer, r.model].filter(Boolean).join(' ') || '—'],
        ['TR-069 / ACS', r => r.acs_binding_id ? el('code', r.acs_device_id) : el('span', 'No active binding', 'muted')],
        ['Status', r => r.archived_at ? badge('ARCHIVED') : r.acs_binding_id ? badge('MANAGED') : badge('INVENTORY')],
        ['Last inform', r => r.last_inform ? new Date(r.last_inform).toLocaleString() : '—'],
        ['Actions', r => {
            const a = el('div', undefined, 'actions');
            if (r.archived_at) return el('span', 'Archived — map the CPE again to use it.', 'muted');
            if (!r.acs_binding_id) a.append(el('span', 'No active ACS binding.', 'muted'));
            else for (const action of ['REFRESH', 'REBOOT']) a.append(button(action === 'REFRESH' ? 'Refresh data' : 'Request reboot', () => modal(action === 'REFRESH' ? 'Refresh CPE data' : 'Request CPE reboot', action === 'REFRESH' ? 'GenieACS will refresh the CPE object now when possible, otherwise at its next inform.' : 'The CPE will reboot if GenieACS can reach it; otherwise the request remains queued until its next inform.', [reason()], d => api('/cpe/' + r.id + '/actions', 'POST', { action, reason: d.reason }), action === 'REFRESH' ? 'Refresh data' : 'Request reboot'), true));
            a.append(button('Archive / remove CPE', () => archiveRecord('Archive or remove CPE', 'A CPE with ACS action history is archived together with its binding; otherwise its inventory record and ACS binding are deleted. Service, billing and payment records are untouched. The same device can be mapped again later.', '/cpe/' + r.id, r.label, result => result.archived ? 'CPE archived.' : 'CPE removed.', getLoader(), 'DELETE', 'Remove', 'Type the CPE label, serial number, or ACS device ID exactly to confirm'), true));
            return a;
        }],
    ], data.devices, 'No CPE has been mapped to this ISP yet. Ask the platform owner to map it to a PPPoE service.'));
    return content;
}
