import { api } from '../core/api.js';
import { badge, button, date, el, field, money, panel, table } from '../core/dom.js';
import { modal } from '../core/forms.js';

export async function subscriptionContent() {
    const data = await api('/platform-subscription');
    const content = panel('Your software subscription', 'This is the invoice your ISP owes for use of the billing platform. It is separate from subscriber invoices. A late subscription makes this administrator workspace read-only; it never disconnects your subscribers.');
    content.append(el('p', 'Access: ' + data.access_state + (data.subscription?.package_name ? ' · Package: ' + data.subscription.package_name : ' · No package assigned yet.') + ' · Amount due: ' + money(data.amount_due_minor)));
    if (data.notices?.length) content.append(el('p', 'Recorded dunning notices. Nothing is emailed from this screen.', 'muted'), table([
        ['Stage', r => badge(r.stage)], ['Invoice', r => 'PL-' + r.invoice_number],
        ['Due', r => date(r.due_at)], ['Recorded', r => date(r.created_at)],
    ], data.notices));
    content.append(table([
        ['Invoice', r => 'PL-' + r.invoice_number],
        ['Period', r => date(r.period_start) + ' to ' + date(r.period_end)],
        ['Base', r => money(r.base_minor)],
        ['Hotspot clients', r => r.hotspot_clients + ' × ' + money(r.hotspot_rate_minor)],
        ['PPPoE clients', r => r.pppoe_clients + ' × ' + money(r.pppoe_rate_minor)],
        ['Total', r => money(r.total_minor)],
        ['Due', r => date(r.due_at)],
        ['Status', r => badge(r.status)],
    ], data.invoices, 'No software invoice has been issued yet.'));
    if (data.invoices.some(r => r.status === 'UNPAID' || r.status === 'PARTIAL')) {
        content.append(button('Pay with M-Pesa', () => modal('Pay software subscription', 'Enter the M-Pesa number that should receive the STK prompt. The exact outstanding invoice amount is used; it cannot be changed in the browser.', [field('phone', 'M-Pesa number', 'tel', { placeholder: '0712345678', autocomplete: 'tel' })], d => api('/platform-subscription/payment-intents', 'POST', d), 'Send STK prompt')));
    }
    return content;
}
