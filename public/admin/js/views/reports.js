import { api, download } from '../core/api.js';
import { amount, badge, button, date, el, field, getLoader, money, panel, table } from '../core/dom.js';
import { modal, notice } from '../core/forms.js';
import { may } from '../core/permissions.js';
import { state } from '../core/state.js';

export async function customerBalancesContent() {
    const data = await api('/customer-balances?limit=200');
    const p = panel('Customer balances', 'Balances are derived from the immutable invoice, receipt, allocation, reversal and credit-note ledger. Reversals reduce collected totals; credit notes reduce outstanding balances without changing cash collected.');
    p.append(table([
        ['Customer', r => el('code', r.customer_id)],
        ['Outstanding', r => money(r.running_balance_minor)],
        ['Last ledger activity', r => r.last_updated ? new Date(r.last_updated).toLocaleString() : '-'],
    ], data.balances, 'No customers yet.'));
    return p;
}

export async function expensesContent() {
    const params = new URLSearchParams();
    if (state.expenseFrom) params.set('from', state.expenseFrom);
    if (state.expenseTo) params.set('to', state.expenseTo);
    const suffix = params.toString() ? '?' + params.toString() : '';
    const [data, totals] = await Promise.all([api('/expenses?limit=200' + suffix), api('/expenses/totals' + suffix)]);
    const actions = el('div', undefined, 'actions');
    if (may('billing.write')) actions.append(button('Record expense', () => modal('Record expense', 'Expenses are append-only financial evidence. A correction must be entered as a new expense that references the original; existing entries cannot be edited or deleted.', [
        field('category', 'Category', 'text', { maxLength: 50, placeholder: 'e.g. ROUTER, FUEL, RENT' }),
        amount(),
        field('expense_date', 'Expense date', 'date', { value: new Date().toISOString().slice(0, 10) }),
        field('description', 'Description', 'textarea', { maxLength: 1000 }),
        field('recorded_by', 'Recorded by', 'text', { required: false, maxLength: 100 }),
    ], d => api('/expenses', 'POST', d), 'Record expense')));
    const fromLabel = el('label', 'From'), fromInput = el('input');
    fromInput.type = 'date'; fromInput.value = state.expenseFrom; fromInput.setAttribute('aria-label', 'Expense start date');
    fromLabel.append(fromInput);
    const toLabel = el('label', 'To'), toInput = el('input');
    toInput.type = 'date'; toInput.value = state.expenseTo; toInput.setAttribute('aria-label', 'Expense end date');
    toLabel.append(toInput);
    actions.append(fromLabel, toLabel, button('Apply range', () => {
        state.expenseFrom = fromInput.value; state.expenseTo = toInput.value; getLoader()();
    }, true));
    const p = panel('Expenses and profit & loss', 'Net collected is derived from receipts and receipt reversals. Credit notes reduce invoice balances but are not cash collected. Expense entries are immutable; monthly profit is collected cash minus recorded expenses.', actions);
    const stats = el('div', undefined, 'stats');
    [[totals.net_minor, 'Net profit'], [totals.total_minor, 'Expenses in range']].forEach(([value, label]) => {
        const stat = el('div', undefined, 'stat');
        stat.append(el('strong', money(value)), el('span', label));
        stats.append(stat);
    });
    p.append(stats);
    p.append(el('h3', 'Monthly profit & loss'), table([
        ['Month', r => r.month], ['Collected', r => money(r.collected_minor)], ['Expenses', r => money(r.expense_minor)],
        ['Net', r => money(r.net_minor)], ['Entries', r => r.receipt_count + ' receipts · ' + r.expense_count + ' expenses'],
    ], totals.profit_loss, 'No collected cash or expenses in this range.'));
    p.append(el('h3', 'Expenses (latest 200)'), table([
        ['Date', r => date(r.expense_date)], ['Category', r => badge(r.category)], ['Description', r => r.description],
        ['Amount', r => money(r.amount_minor)], ['Recorded by', r => r.recorded_by || '-'],
    ], data.expenses, 'No expenses recorded in this range.'));
    return p;
}

export async function reportsContent() {
    const params = new URLSearchParams();
    if (state.reportFrom) params.set('from', state.reportFrom);
    if (state.reportTo) params.set('to', state.reportTo);
    const querySuffix = params.toString() ? '?' + params.toString() : '';
    const data = await api('/reports/summary' + querySuffix);
    const report = panel('Revenue reports', 'Figures are derived from the same immutable invoice, receipt, reversal and credit-note ledger used by subscriber balances. Reversals reduce collected totals; credit notes reduce outstanding balances without editing issued invoices. The window uses inclusive calendar days in UTC.');
    const controls = el('div', undefined, 'actions');
    const fromLabel = el('label', 'From'), fromInput = el('input');
    fromInput.type = 'date'; fromInput.value = data.range.from; fromInput.setAttribute('aria-label', 'Report start date');
    fromLabel.append(fromInput);
    const toLabel = el('label', 'To'), toInput = el('input');
    toInput.type = 'date'; toInput.value = data.range.to; toInput.setAttribute('aria-label', 'Report end date');
    toLabel.append(toInput);
    controls.append(fromLabel, toLabel, button('Apply range', () => {
        state.reportFrom = fromInput.value; state.reportTo = toInput.value; getLoader()();
    }));
    report.append(controls);
    const stats = el('div', undefined, 'stats');
    [[data.invoices.invoicedMinor, 'Invoiced'], [data.receipts.netMinor, 'Net collected'],
     [data.invoices.creditedMinor, 'Credit notes'], [data.invoices.outstandingMinor, 'Outstanding'],
     [data.receipts.unallocatedMinor, 'Unallocated receipts']]
        .forEach(([value, label]) => {
            const stat = el('div', undefined, 'stat');
            stat.append(el('strong', money(value)), el('span', label));
            stats.append(stat);
        });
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
    if (may('reports.export')) content.append(exports);
    return content;
}
