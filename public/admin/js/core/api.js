import { $, platformMode, state } from './state.js';
import { el } from './dom.js';
import { applyNavPermissions } from './permissions.js';

export function logout(message = '') {
    state.token = '';
    state.invitationLinks.clear();
    $('invitation-dialog').close();
    $('invitation-link').value = '';
    state.epoch++;
    state.subscriberId = '';
    state.sessionRole = '';
    state.sessionPermissions = [];
    state.sessionCapabilities = [];
    state.noAccess = false;
    applyNavPermissions();
    $('workspace').hidden = true;
    $('login-screen').hidden = false;
    $('login-error').textContent = message;
    $('content').replaceChildren();
    $('form-dialog').close();
    $('fields').replaceChildren();
    $('login-form').reset();
    $('user-name').textContent = '';
    $('user-role').textContent = platformMode ? 'Platform owner' : 'ISP administrator';
    $('user-initials').textContent = 'HB';
    $('last-updated').textContent = '';
    document.body.classList.remove('nav-open');
    document.querySelectorAll('a[href^="/login.html"]').forEach(a => { a.href = '/login.html'; });
    $('login-form').elements.username.focus();
}

export async function api(route, method = 'GET', body) {
    const issuedToken = state.token;
    const response = await fetch((platformMode ? '/api/platform' : '/api/admin') + route, {
        method,
        headers: {
            ...(issuedToken ? { Authorization: 'Bearer ' + issuedToken } : {}),
            ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        cache: 'no-store',
        credentials: 'omit',
    });
    let data;
    try { data = await response.json(); } catch (_err) { throw new Error('The server returned an unexpected response.'); }
    if (issuedToken && issuedToken !== state.token) throw new Error('Session changed. Sign in again.');
    if (response.status === 401 && issuedToken) logout('Your session ended. Please sign in again.');
    if (!response.ok) throw new Error(data.error || 'Request failed (' + response.status + ').');
    return data;
}

export async function download(route, filename) {
    const issuedToken = state.token;
    const response = await fetch((platformMode ? '/api/platform' : '/api/admin') + route, {
        headers: issuedToken ? { Authorization: 'Bearer ' + issuedToken } : {},
        cache: 'no-store',
        credentials: 'omit',
    });
    if (response.status === 401 && issuedToken) { logout('Your session ended. Please sign in again.'); throw new Error('Session ended.'); }
    if (!response.ok) {
        let message = 'Download failed (' + response.status + ').';
        try { message = (await response.json()).error || message; } catch (_err) { /* non-JSON error body */ }
        throw new Error(message);
    }
    if (issuedToken && issuedToken !== state.token) throw new Error('Session changed. Sign in again.');
    const url = URL.createObjectURL(await response.blob());
    const link = el('a'); link.href = url; link.download = filename;
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}
