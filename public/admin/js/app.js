import { $, platformMode, state, titles } from './core/state.js';
import { api, logout } from './core/api.js';
import { el, field, initials, panel, setLoader } from './core/dom.js';
import { modal, notice } from './core/forms.js';
import { applyNavPermissions } from './core/permissions.js';
import { overviewContent } from './views/overview.js';
import { plansContent } from './views/plans.js';
import { subscribersContent } from './views/subscribers.js';
import { billing } from './views/billing.js';
import { customerBalancesContent, expensesContent, reportsContent } from './views/reports.js';
import { exceptionsContent, paybillContent, transactionsContent } from './views/payments.js';
import { fraudContent, networkContent, trafficLogsContent } from './views/network.js';
import { gatewayContent, staffContent } from './views/settings.js';
import { cpeContent } from './views/cpe.js';
import { supportTicketsContent } from './views/support.js';
import { subscriptionContent } from './views/subscription.js';
import { platformContent } from './views/platform.js';

export async function load() {
    if (!state.token) return;
    if (state.noAccess) {
        $('page-title').textContent = 'Workspace access';
        $('content').replaceChildren(panel('No workspace access', 'No actions have been granted to this staff account yet. Ask your ISP administrator to enable the permissions you need in Staff & permissions.'));
        return;
    }
    const currentEpoch = ++state.epoch;
    notice('');
    $('page-title').textContent = titles[state.view];
    $('content').setAttribute('aria-busy', 'true');
    document.querySelectorAll('[data-view]').forEach(b => {
        if (b.dataset.view === state.view) b.setAttribute('aria-current', 'page');
        else b.removeAttribute('aria-current');
    });
    $('content').replaceChildren(el('p', 'Loading records...', 'muted'));
    try {
        if (platformMode) {
            const content = await platformContent();
            if (currentEpoch === state.epoch) $('content').replaceChildren(content);
            return;
        }
        if (state.view === 'billing') { await billing(currentEpoch); return; }
        let content;
        if (state.view === 'reports') content = await reportsContent();
        else if (state.view === 'customer-balances') content = await customerBalancesContent();
        else if (state.view === 'expenses') content = await expensesContent();
        else if (state.view === 'support-tickets') content = await supportTicketsContent();
        else if (state.view === 'traffic-logs') content = await trafficLogsContent();
        else if (state.view === 'staff') content = await staffContent();
        else if (state.view === 'overview') content = await overviewContent();
        else if (state.view === 'subscribers') content = await subscribersContent();
        else if (state.view === 'plans') content = await plansContent();
        else if (state.view === 'subscription') content = await subscriptionContent();
        else if (state.view === 'cpe') content = await cpeContent();
        else if (state.view === 'fraud') content = await fraudContent();
        else if (state.view === 'transactions') content = await transactionsContent();
        else if (state.view === 'network') content = await networkContent();
        else if (state.view === 'paybill') content = await paybillContent();
        else if (state.view === 'gateways') content = await gatewayContent();
        else content = await exceptionsContent();
        if (currentEpoch === state.epoch) $('content').replaceChildren(content);
    } catch (err) {
        if (currentEpoch === state.epoch) {
            $('content').replaceChildren(el('p', 'Records could not be loaded. Use Refresh to try again.'));
            notice(err.message, true);
        }
    } finally {
        if (currentEpoch === state.epoch) {
            $('content').setAttribute('aria-busy', 'false');
            $('last-updated').textContent = 'Checked ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        }
    }
}

setLoader(load);

$('login-form').addEventListener('submit', async event => {
    event.preventDefault();
    const submit = event.submitter || event.target.querySelector('button[type="submit"]');
    if (submit) submit.disabled = true;
    $('login-error').textContent = '';
    try {
        const data = await api('/login', 'POST', Object.fromEntries(new FormData(event.target)));
        state.token = data.token;
        const identity = await api('/me');
        const user = identity.user || {};
        state.sessionRole = user.role || '';
        state.sessionPermissions = Array.isArray(user.permissions) ? user.permissions : [];
        state.sessionCapabilities = Array.isArray(identity.capabilities) ? identity.capabilities : [];
        applyNavPermissions();
        const username = user.sub || user.username || '';
        $('context').textContent = identity.tenant?.name || (platformMode ? 'Software owner workspace' : 'ISP administration');
        $('user-name').textContent = username;
        $('user-name').title = username;
        $('user-role').textContent = user.role === 'SUPER_ADMIN' ? 'Platform owner' : user.role === 'ISP_STAFF' ? 'ISP staff' : 'ISP administrator';
        $('user-initials').textContent = initials(username);
        if (identity.tenant) document.querySelectorAll('a[href^="/login.html"]').forEach(a => { a.href = '/login.html?isp=' + encodeURIComponent(identity.tenant.slug); });
        event.target.reset();
        $('login-screen').hidden = true; $('workspace').hidden = false;
        const available = [...document.querySelectorAll('[data-view]')].filter(b => !b.hidden).map(b => b.dataset.view);
        state.noAccess = state.sessionRole === 'ISP_STAFF' && available.length === 0;
        state.view = state.noAccess ? 'overview' : available.includes('overview') ? 'overview' : available[0];
        state.offset = 0;
        await load();
        window.scrollTo(0, 0);
        $('main').focus();
    } catch (err) { $('login-error').textContent = err.message; } finally { submit.disabled = false; }
});

document.querySelectorAll('[data-view]').forEach(b => b.addEventListener('click', () => {
    const wasNavOpen = document.body.classList.contains('nav-open');
    state.view = b.dataset.view; state.offset = 0; load();
    if (wasNavOpen) { setNavOpen(false, false); $('page-title').focus(); }
}));

$('change-password').addEventListener('click', () => modal('Change your password', 'You will need to sign in again after saving.', [
    field('current_password', 'Current password', 'password', { autocomplete: 'current-password' }),
    field('password', 'New password', 'password', { minLength: 12, maxLength: 72, autocomplete: 'new-password' }),
], async d => { await api('/password', 'POST', d); logout('Password changed. Sign in again.'); }, 'Change password'));

$('close-invitation').addEventListener('click', () => $('invitation-dialog').close());
$('copy-invitation').addEventListener('click', async () => {
    try {
        await navigator.clipboard.writeText($('invitation-link').value);
        $('copy-status').textContent = 'Link copied. Send it privately to the intended administrator.';
    } catch (_err) {
        $('invitation-link').focus(); $('invitation-link').select();
        $('copy-status').textContent = 'Press Ctrl+C (or Copy on your device) to copy the selected link.';
    }
});

$('logout').addEventListener('click', () => logout());
$('refresh').addEventListener('click', () => load());
$('close-dialog').addEventListener('click', () => $('form-dialog').close());
$('form-dialog').addEventListener('cancel', e => { if (state.saving) e.preventDefault(); });

// Mobile navigation: off-canvas drawer with focus handling.
const mobileNav = window.matchMedia('(max-width: 1024px)');
let navReturnFocus = null;
function syncNavState() {
    const closedOnMobile = mobileNav.matches && !document.body.classList.contains('nav-open');
    const nav = $('side-nav');
    if (!nav) return;
    nav.inert = closedOnMobile;
    if (closedOnMobile) nav.setAttribute('aria-hidden', 'true');
    else nav.removeAttribute('aria-hidden');
}
function setNavOpen(open, restoreFocus = true) {
    if (open === document.body.classList.contains('nav-open')) return;
    const toggle = $('nav-toggle');
    if (open) {
        navReturnFocus = document.activeElement;
        document.body.classList.add('nav-open');
        if (toggle) toggle.setAttribute('aria-expanded', 'true');
        syncNavState();
        const first = document.querySelector('#side-nav nav button');
        if (first) first.focus();
    } else {
        document.body.classList.remove('nav-open');
        if (toggle) toggle.setAttribute('aria-expanded', 'false');
        syncNavState();
        const target = navReturnFocus && document.getElementById('side-nav').contains(navReturnFocus) ? toggle : navReturnFocus;
        if (restoreFocus && target && typeof target.focus === 'function') target.focus();
        navReturnFocus = null;
    }
}
if ($('nav-toggle')) {
    $('nav-toggle').addEventListener('click', () => setNavOpen(!document.body.classList.contains('nav-open')));
    const scrim = document.querySelector('.nav-scrim');
    if (scrim) scrim.addEventListener('click', () => setNavOpen(false));
    document.addEventListener('keydown', event => {
        if (!document.body.classList.contains('nav-open')) return;
        if (event.key === 'Escape') { event.preventDefault(); setNavOpen(false); return; }
        if (event.key !== 'Tab') return;
        const focusable = [...document.querySelectorAll('#side-nav a[href], #side-nav button:not([disabled])')].filter(node => node.getClientRects().length > 0);
        if (!focusable.length) return;
        const first = focusable[0], last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    });
    const onViewportChange = event => { if (!event.matches) setNavOpen(false, false); syncNavState(); };
    if (mobileNav.addEventListener) mobileNav.addEventListener('change', onViewportChange);
    else if (mobileNav.addListener) mobileNav.addListener(onViewportChange);
}
syncNavState();

const passwordToggle = $('toggle-password');
if (passwordToggle) {
    const passwordInput = $('login-password') || $('login-form').elements.password;
    passwordToggle.addEventListener('click', () => {
        const show = passwordInput.type === 'password';
        passwordInput.type = show ? 'text' : 'password';
        passwordToggle.textContent = show ? 'Hide' : 'Show';
        passwordToggle.setAttribute('aria-pressed', String(show));
        passwordInput.focus();
    });
}
