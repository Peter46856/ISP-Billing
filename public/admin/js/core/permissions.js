import { platformMode, state, viewPermission } from './state.js';

export function may(permission) {
    return state.sessionRole !== 'ISP_STAFF' || state.sessionPermissions.includes(permission);
}

export function applyNavPermissions() {
    document.querySelectorAll('[data-view]').forEach(buttonEl => {
        const target = buttonEl.dataset.view;
        if (platformMode || state.sessionRole !== 'ISP_STAFF') { buttonEl.hidden = false; return; }
        if (target === 'staff') { buttonEl.hidden = true; return; }
        if (target === 'overview') {
            buttonEl.hidden = !['subscribers.read', 'plans.read', 'payments.read']
                .every(permission => state.sessionPermissions.includes(permission));
            return;
        }
        const required = viewPermission[target];
        buttonEl.hidden = !!required && !state.sessionPermissions.includes(required);
    });
}
