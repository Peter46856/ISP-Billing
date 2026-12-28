import { $ } from '../core/state.js';
import { state } from '../core/state.js';
import { api } from '../core/api.js';
import { accessLabel, amount, badge, button, date, el, field, money, panel, reason, routerJob, table } from '../core/dom.js';
import { archiveRecord, modal, notice } from '../core/forms.js';
import { may } from '../core/permissions.js';

export async function billing(currentEpoch) {
    const data = await api('/subscribers?limit=200');
    if (currentEpoch !== state.epoch) return;
    const p = panel('Subscriber billing', 'Choose a subscriber to view invoices and available receipts. Showing up to 200 contacts.');
    const label = el('label', 'Subscriber'), select = el('select');
    select.id = 'billing-subscriber'; label.htmlFor = select.id;
    const blank = el('option', 'Choose a subscriber'); blank.value = ''; select.append(blank);
    data.subscribers.forEach(r => {
        const o = el('option', r.display_name + ' (' + r.external_reference + ')');
        o.value = r.id; select.append(o);
    });
    select.value = state.subscriberId; label.append(select); p.append(label);
    $('content').replaceChildren(p);
    const details = el('div'); p.append(details);
    let selectionVersion = 0;
    const update = async () => {
        const selection = ++selectionVersion;
        state.subscriberId = select.value;
        details.replaceChildren();
        if (!state.subscriberId) return;
        const chosen = state.subscriberId;
        try {
            const [customer, invoices, receipts, messages] = await Promise.all([
                api('/subscribers/' + chosen),
                api('/subscribers/' + chosen + '/invoices?limit=200'),
                api('/subscribers/' + chosen + '/receipts?limit=200'),
                api('/subscribers/' + chosen + '/notifications?limit=200'),
            ]);
            if (currentEpoch !== state.epoch || selection !== selectionVersion) return;
            const actions = el('div', undefined, 'actions');
            const mayBill = may('billing.write');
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
                        field('item3_unit_price_minor', 'Line 3 unit price (minor units)', 'text', { required: false, pattern: '(0|[1-9][0-9]{0,11})' }),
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
                            delete body['item' + line + '_description'];
                            delete body['item' + line + '_quantity'];
                            delete body['item' + line + '_unit_price_minor'];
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
                    modal('Record cash receipt', 'Record only cash already received. Use the unique cashbook reference. Receipts cannot be edited or reassigned. Payment method and receiver are permanent receipt metadata.', [
                        field('external_reference', 'Unique cashbook reference', 'text', { pattern: '[A-Za-z0-9._:-]{1,100}' }),
                        field('payment_method', 'Payment method', 'select', { value: 'CASH', options: [['CASH', 'Cash'], ['BANK', 'Bank deposit'], ['MPESA_C2B', 'M-Pesa PayBill'], ['OTHER', 'Other']] }),
                        field('received_by', 'Received by', 'text', { required: false, maxLength: 100, placeholder: 'Defaults to your account' }),
                        amount(), reason(),
                    ], d => api('/billing-receipts', 'POST', { ...d, subscriber_id: chosen, source: 'CASH_MANUAL' }), 'Confirm cash received');
                }, true), button('Associate transaction', () => {
                    modal('Associate confirmed transaction', 'Only SUCCESS transactions without Hotspot vouchers qualify. Verify subscriber ownership independently of the payer phone. The payment method and receiver are stored with the permanent receipt.', [
                        field('transaction_id', 'Transaction ID'),
                        field('external_reference', 'Exact checkout reference'),
                        field('payment_method', 'Payment method', 'select', { value: 'MOBILE_MONEY', options: [['MOBILE_MONEY', 'Mobile money'], ['MPESA_C2B', 'M-Pesa PayBill'], ['BANK', 'Bank transfer'], ['OTHER', 'Other']] }),
                        field('received_by', 'Received by', 'text', { required: false, maxLength: 100, placeholder: 'Defaults to your account' }),
                        reason(),
                    ], d => api('/billing-receipts', 'POST', { ...d, subscriber_id: chosen, source: 'TRANSACTION' }));
                }, true));
            }
            const mayMessage = may('subscribers.write');
            details.append(el('h3', 'Services'), table([
                ['Service', r => r.service_reference],
                ['Plan', r => r.plan_name + ' · ' + money(Math.round(Number(r.price_kes) * 100))],
                ['Access', r => r.access_type],
                ['PayBill account', r => r.billing_account],
                ['Live access', r => accessLabel(r)],
                ['Last router job', r => routerJob(r)],
                ['Amount due', r => money(r.outstanding_minor)],
                ['Paid until', r => r.covered_until ? date(r.covered_until) : 'Not paid'],
                ['Automatic renewal', r => r.auto_billing ? 'Enabled' : 'Off'],
            ], customer.services, 'No services yet. Add a service for this subscriber.'));
            details.append(actions, el('h3', 'Invoices (latest 200)'));
            details.append(table([
                ['Invoice', r => '#' + r.invoice_number],
                ['Period', r => date(r.period_start) + ' to ' + date(r.period_end)],
                ['Due', r => date(r.due_date)],
                ['Total', r => money(r.total_minor)],
                ['Credited', r => money(r.credited_minor)],
                ['Outstanding', r => money(r.outstanding_minor)],
                ['Status', r => badge(r.payment_status)],
                ['Action', r => {
                    const group = el('div');
                    const pay = button('Allocate payment', () => {
                        const available = receipts.receipts.filter(x => BigInt(x.unallocated_minor) > 0n);
                        if (!available.length) return notice('Record an eligible receipt with available funds first.', true);
                        const request_key = crypto.randomUUID();
                        modal('Allocate payment to invoice #' + r.invoice_number, 'Outstanding: ' + money(r.outstanding_minor) + '. Confirm the amount before saving. Allocations cannot be edited.', [
                            field('receipt_id', 'Receipt', 'select', { options: available.map(x => [x.id, x.external_reference + ' - available ' + money(x.unallocated_minor)]) }),
                            amount(), reason(),
                        ], d => api('/invoices/' + r.id + '/allocations', 'POST', { ...d, request_key }), 'Allocate payment');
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
                        try {
                            const history = await api('/invoices/' + r.id + '/allocations?limit=200');
                            if (currentEpoch !== state.epoch) return;
                            const section = panel('Invoice #' + r.invoice_number + ' allocations', 'Latest 200 entries. A reversal appends a compensating entry; the original row is never edited.');
                            const items = await api('/invoices/' + r.id + '/items');
                            if (currentEpoch !== state.epoch) return;
                            if (items.items.length) section.append(el('h3', 'Line items'), table([['Line', x => x.line_no], ['Description', x => x.description], ['Quantity', x => x.quantity], ['Unit price', x => money(x.unit_price_minor)], ['Total', x => money(x.total_minor)]], items.items, 'No itemised lines.'));
                            section.append(table([
                                ['Receipt ID', x => el('code', x.receipt_id)],
                                ['Amount', x => money(x.amount_minor)],
                                ['Recorded', x => date(x.created_at)],
                                ['Reason', x => x.reason],
                                ['Reversal', x => x.reversal_id ? el('span', 'Reversed ' + date(x.reversed_at) + ' · ' + x.reversal_reason, 'muted') : (mayBill ? button('Reverse', () => modal('Reverse allocation', 'This appends a full-value compensating entry, re-opens the invoice and pauses automatic allocation for the receipt. The original entry is kept. Reason is audited.', [reason()], d => api('/allocations/' + x.id + '/reverse', 'POST', { ...d, request_key: crypto.randomUUID() }), 'Reverse allocation', () => update()), true) : el('span', '-', 'muted'))],
                            ], history.allocations));
                            const credits = await api('/invoices/' + r.id + '/credit-notes?limit=200');
                            if (currentEpoch !== state.epoch) return;
                            section.append(el('h3', 'Credit notes'), table([['Recorded', x => date(x.created_at)], ['Category', x => badge(x.category)], ['Amount', x => money(x.amount_minor)], ['Reason', x => x.reason]], credits.credit_notes, 'No credit notes on this invoice.'));
                            details.append(section); section.scrollIntoView({ block: 'nearest' });
                        } catch (err) { notice(err.message, true); }
                    }, true));
                    return group;
                }],
            ], invoices.invoices, 'No invoices yet. Issue the first invoice for this subscriber.'));
            details.append(el('h3', 'Receipts (latest 200)'), table([
                ['Reference', r => r.external_reference],
                ['Source', r => r.source],
                ['Method', r => r.payment_method || '-'],
                ['Received by', r => r.received_by || '-'],
                ['Received', r => money(r.amount_minor)],
                ['Available', r => money(r.unallocated_minor)],
                ['Date', r => date(r.created_at)],
                ['Status', r => r.receipt_reversed ? badge('REVERSED') : 'Active'],
                ['Action', r => r.receipt_reversed ? el('span', 'Reversed', 'muted') : (mayBill ? button('Reverse', () => modal('Reverse receipt', 'Reverse only after reversing every allocation from this receipt. The compensating entry is appended; the receipt stays in history. Reason is audited.', [reason()], d => api('/billing-receipts/' + r.id + '/reverse', 'POST', { ...d, request_key: crypto.randomUUID() }), 'Reverse receipt', () => update()), true) : el('span', '-', 'muted'))],
            ], receipts.receipts, 'No receipts recorded.'));
            details.append(el('h3', 'Subscriber messages (latest 200)'), table([
                ['Kind', r => badge(r.kind)],
                ['Recipient', r => r.recipient],
                ['Status', r => badge(r.status)],
                ['Attempts', r => r.attempts],
                ['Message', r => r.body],
                ['Queued', r => date(r.created_at)],
                ['Sent', r => r.sent_at ? date(r.sent_at) : '-'],
                ['Provider reference', r => r.provider_reference || '-'],
                ['Action', r => {
                    if (!mayMessage) return el('span', '-', 'muted');
                    if (r.status === 'QUEUED') return button('Cancel', () => archiveRecord('Cancel queued message', 'Cancelling prevents the SMS worker from submitting this message. The message row is kept with a cancellation reason. Type the recipient number exactly to confirm.', '/notifications/' + r.id + '/cancel', r.recipient, () => 'Queued message cancelled.', update, 'POST', 'Cancel message'), true);
                    if (['SENT', 'FAILED', 'CANCELLED'].includes(r.status)) return button('Delete', () => archiveRecord('Delete message record', 'Only terminal messages can be deleted. This removes the message row but not its invoice, receipt or access history. Type the recipient number exactly to confirm.', '/notifications/' + r.id, r.recipient, () => 'Message record deleted.', update, 'DELETE', 'Delete message'), true);
                    return el('span', 'With SMS worker', 'muted');
                }],
            ], messages.notifications, 'No invoice or reminder messages have been queued. Messages are queued only while this ISP has an active SMS gateway.'));
        } catch (err) { if (currentEpoch === state.epoch) notice(err.message, true); }
    };
    select.addEventListener('change', update);
    await update();
}
