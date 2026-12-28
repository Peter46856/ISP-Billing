import { api } from '../core/api.js';
import { badge, button, date, el, field, money, pager, panel, reason, table } from '../core/dom.js';
import { modal } from '../core/forms.js';
import { state } from '../core/state.js';

export async function paybillContent() {
    const section = panel('PayBill confirmations', 'Confirmations are matched by the permanent service account, never the payer phone. Unmatched money stays here until an operator assigns it; receipts cannot be reassigned after matching.');
    const local = { status: 'REVIEW', q: '', offset: 0 };
    const form = el('div', undefined, 'filters');
    const statusLabel = el('label', 'Show'), statusSelect = el('select');
    [['REVIEW', 'Unmatched'], ['MATCHED', 'Matched'], ['ALL', 'All']].forEach(([value, text]) => {
        const option = el('option', text); option.value = value; statusSelect.append(option);
    });
    const searchLabel = el('label', 'Account or receipt contains'), search = el('input');
    search.placeholder = 'P0000000001'; search.maxLength = 100; search.autocomplete = 'off';
    statusLabel.append(statusSelect); searchLabel.append(search);
    form.append(statusLabel, searchLabel, button('Apply filters', () => {
        local.status = statusSelect.value; local.q = search.value.trim(); local.offset = 0; refresh();
    }, true));
    const summaryLine = el('p', 'Loading queue...', 'muted'), results = el('div');
    section.append(form, summaryLine, results);
    let version = 0;
    function localPager(total) {
        const pagerEl = el('div', undefined, 'pager');
        const previous = button('Previous', () => { local.offset = Math.max(0, local.offset - 50); refresh(); }, true);
        const next = button('Next', () => { local.offset += 50; refresh(); }, true);
        previous.disabled = local.offset === 0;
        next.disabled = local.offset + 50 >= total;
        const from = total === 0 ? 0 : local.offset + 1, to = Math.min(local.offset + 50, total);
        pagerEl.append(previous, el('span', 'Records ' + from + '–' + to + ' of ' + total), next);
        return pagerEl;
    }
    async function refresh() {
        const current = ++version;
        const params = new URLSearchParams({ status: local.status, limit: '50', offset: String(local.offset) });
        if (local.q) params.set('q', local.q);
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
                ['Action', r => r.status === 'REVIEW' ? button('Match service', () => modal('Match PayBill receipt', 'Verify the payer intended this service account. Matched receipts cannot be reassigned.', [field('billing_account', 'Permanent service billing account', 'text', { pattern: 'P([0-9]{10}|[A-F0-9]{16})' }), reason()], d => api('/paybill-payments/' + r.id + '/match', 'POST', d), 'Match receipt', refresh), true) : (r.billing_account || 'Recorded')],
            ], data.payments, 'No PayBill confirmations match this filter.'), localPager(data.total));
        } catch (err) {
            if (current === version) { summaryLine.textContent = ''; results.replaceChildren(el('p', err.message, 'muted')); }
        }
    }
    await refresh();
    return section;
}

export async function transactionsContent() {
    const data = await api('/transactions?limit=50&offset=' + state.offset);
    const content = panel('Payment transactions', 'Provider observations and payment outcomes. No automatic financial adjustments are made here.');
    content.append(table([
        ['Transaction ID', r => el('code', r.id)], ['Provider', r => r.provider], ['Phone', r => r.phone],
        ['KES', r => r.amount], ['Status', r => badge(r.status)], ['Date', r => date(r.created_at)],
    ], data.transactions), pager(data.transactions.length));
    return content;
}

export async function exceptionsContent() {
    const data = await api('/payment-events?status=REVIEW');
    const content = panel('Events requiring review', 'Latest 100 exceptions. Use the reconciliation API workflow to investigate before resolving.');
    content.append(table([
        ['Event ID', r => el('code', r.id)], ['Provider', r => r.provider], ['Status', r => badge(r.status)],
        ['Attempts', r => r.attempts], ['Last error', r => r.last_error || '-'],
    ], data.events));
    return content;
}
