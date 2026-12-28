import { api } from '../core/api.js';
import { badge, button, el, field, getLoader, panel, reason, table } from '../core/dom.js';
import { archiveRecord, modal, notice, restoreRecord } from '../core/forms.js';
import { may } from '../core/permissions.js';

export async function supportTicketsContent() {
    const [data, contacts] = await Promise.all([api('/support-tickets?limit=200'), api('/subscribers?limit=200')]);
    const actions = el('div', undefined, 'actions');
    if (may('subscribers.write')) actions.append(button('Open ticket', () => modal('Open support ticket', 'Tickets are operational records. Messages and closure reasons are kept with the ticket; closing, archiving and restoring are audited.', [
        field('subscriber_id', 'Subscriber', 'select', { options: contacts.subscribers.map(s => [s.id, s.display_name + ' (' + s.external_reference + ')']) }),
        field('subject', 'Subject', 'text', { maxLength: 200 }),
        field('description', 'Description', 'textarea', { maxLength: 5000, minLength: 10 }),
        field('assigned_to', 'Assigned to', 'text', { required: false, maxLength: 100 }),
    ], d => api('/support-tickets', 'POST', d), 'Open ticket')));
    const p = panel('Support tickets', 'Tickets track customer support work separately from billing. They never change invoices, balances or network access.', actions);
    const detail = el('div');
    p.append(table([
        ['Subject', r => r.subject],
        ['Customer', r => r.customer_name || r.external_reference],
        ['Status', r => badge(r.status)],
        ['Assigned', r => r.assigned_to || '-'],
        ['Opened', r => new Date(r.created_at).toLocaleString()],
        ['Open', r => button('View thread', () => showTicket(r), true)],
    ], data.tickets, 'No support tickets yet.'));
    p.append(detail);
    async function showTicket(row) {
        try {
            const thread = await api('/support-tickets/' + row.id);
            const section = panel(thread.ticket.subject, 'Customer: ' + (thread.ticket.customer_name || thread.ticket.external_reference) + ' · Status: ' + thread.ticket.status + (thread.ticket.archived_at ? ' · Archived' : ''));
            section.append(el('p', thread.ticket.description));
            section.append(el('h3', 'Messages'), table([
                ['Author', r => r.author], ['Message', r => r.body], ['Posted', r => new Date(r.created_at).toLocaleString()],
            ], thread.messages, 'No messages yet.'));
            if (may('subscribers.write')) {
                const controls = el('div', undefined, 'actions');
                if (thread.ticket.archived_at) {
                    controls.append(button('Restore ticket', () => restoreRecord('Restore ticket', 'Restoring returns the ticket to normal lists. Its messages and history are unchanged.', '/support-tickets/' + row.id + '/restore', () => showTicket(row), 'Ticket restored.'), true));
                } else {
                    controls.append(button('Add message', () => modal('Add ticket message', 'Messages are append-only and remain with the ticket.', [field('body', 'Message', 'textarea', { maxLength: 5000 })], d => api('/support-tickets/' + row.id + '/messages', 'POST', d), 'Post message', () => showTicket(row)), true));
                    if (thread.ticket.status === 'OPEN') controls.append(button('Mark pending', () => api('/support-tickets/' + row.id + '/status', 'PATCH', { status: 'PENDING' }).then(() => showTicket(row)).catch(err => notice(err.message, true)), true));
                    if (['OPEN', 'PENDING'].includes(thread.ticket.status)) controls.append(button('Resolve', () => modal('Resolve ticket', 'Resolving a ticket records a reason and requires its subject to be typed exactly. The ticket and messages are retained.', [field('confirm', 'Type "' + thread.ticket.subject + '" exactly to confirm', 'text'), reason()], d => api('/support-tickets/' + row.id + '/status', 'PATCH', { status: 'RESOLVED', close_reason: d.reason, confirm: d.confirm }), 'Resolve ticket', () => showTicket(row)), true));
                    controls.append(button('Archive ticket', () => archiveRecord('Archive ticket', 'Archiving hides the ticket from normal lists and keeps every message. Type the subject exactly to confirm.', '/support-tickets/' + row.id + '/archive', thread.ticket.subject, () => 'Ticket archived.', () => getLoader(), 'POST'), true));
                }
                section.append(controls);
            }
            detail.replaceChildren(section); section.scrollIntoView({ block: 'nearest' });
        } catch (err) { notice(err.message, true); }
    }
    return p;
}
