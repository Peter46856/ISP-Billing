import { state } from './state.js';

let loader = async () => {};
export const setLoader = fn => { loader = fn; };
export const getLoader = () => loader;

export const el = (tag, text, cls) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (cls) node.className = cls;
    return node;
};

export const money = value => {
    const n = BigInt(value || '0');
    return 'KES ' + (n / 100n).toLocaleString('en-KE') + '.' + (n % 100n).toString().padStart(2, '0');
};

export const date = value => value ? String(value).slice(0, 10) : '-';

export function badge(value) {
    return el('span', String(value), 'badge' +
        (/FAILED|ERROR|REVIEW|REVERSED/.test(value) ? ' bad' :
            /PENDING|DRAFT|PARTIAL|SUSPENDED|UNPAID/.test(value) ? ' warn' : ''));
}

export function initials(name) {
    const clean = String(name || '').trim();
    if (!clean) return 'HB';
    const parts = clean.split(/[^a-zA-Z0-9]+/).filter(Boolean);
    if (!parts.length) return 'HB';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[1][0]).toUpperCase();
}

export function accessLabel(r) {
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

export function routerJob(r) {
    if (!r.last_job_status) return 'None';
    return (r.last_job_operation || 'JOB') + ' · ' + r.last_job_status +
        (r.last_job_error ? ' — ' + String(r.last_job_error).slice(0, 90) : '');
}

export function button(label, fn, secondary = false) {
    const b = el('button', label, secondary ? 'secondary' : '');
    b.type = 'button';
    b.addEventListener('click', fn);
    return b;
}

export function table(columns, rows, empty = 'No records yet.') {
    const wrap = el('div', undefined, 'table-wrap'), t = el('table'), head = el('thead'), tr = el('tr');
    columns.forEach(c => { const th = el('th', c[0]); th.scope = 'col'; tr.append(th); });
    head.append(tr); t.append(head);
    const body = el('tbody');
    if (!rows.length) {
        const td = el('td', empty, 'empty'); td.colSpan = columns.length;
        const r = el('tr'); r.append(td); body.append(r);
    }
    rows.forEach(row => {
        const r = el('tr');
        columns.forEach(c => {
            const td = el('td'), value = c[1](row);
            td.dataset.label = String(c[0]);
            td.append(value instanceof Node ? value : document.createTextNode(String(value ?? '-')));
            r.append(td);
        });
        body.append(r);
    });
    t.append(body); wrap.append(t); return wrap;
}

export function panel(title, description, action) {
    const p = el('section', undefined, 'panel'), h = el('div', undefined, 'section-head'), left = el('div');
    left.append(el('h2', title));
    if (description) left.append(el('p', description));
    h.append(left);
    if (action) h.append(action);
    p.append(h); return p;
}

export function pager(count) {
    const p = el('div', undefined, 'pager');
    const prev = button('Previous', () => { state.offset = Math.max(0, state.offset - 50); loader(); }, true);
    const next = button('Next', () => { state.offset += 50; loader(); }, true);
    prev.disabled = state.offset === 0;
    next.disabled = count < 50;
    p.append(prev, el('span', 'From record ' + (state.offset + 1)), next);
    return p;
}

export const field = (name, label, type = 'text', options = {}) => ({ name, label, type, ...options });
export const reason = () => field('reason', 'Reason / ownership verification', 'textarea', { maxLength: 1000, minLength: 10 });
export const amount = () => field('amount_minor', 'Amount in KES minor units (10000 = KES 100.00)', 'text', { pattern: '[1-9][0-9]{0,11}', maxLength: 12, placeholder: '10000' });
