import { api } from '../core/api.js';
import { button, el, getLoader, panel } from '../core/dom.js';
import { state } from '../core/state.js';
import { createSubscriber } from './subscribers.js';

export async function overviewContent() {
    const [subs, plans, events] = await Promise.all([api('/subscribers?limit=200'), api('/plans'), api('/payment-events')]);
    const content = el('div'), stats = el('div', undefined, 'stats');
    [[subs.subscribers.length, 'Subscribers loaded (up to 200)'],
     [plans.plans.filter(p => p.is_active).length, 'Active service plans'],
     [events.events.length, 'Review events (latest 100)']]
        .forEach(([n, text]) => {
            const stat = el('div', undefined, 'stat');
            stat.append(el('strong', n), el('span', text));
            stats.append(stat);
        });
    const p = panel('Start with a subscriber', 'Add a contact, create a service, then issue an invoice and record its payment.',
        button('Add subscriber', () => createSubscriber('PPPOE')));
    p.append(el('p', 'Network activation and payment processing depend on your configured router, gateway and workers. This page does not infer their readiness.', 'muted'));
    const setup = await api('/setup-status'), checklist = panel('ISP setup', 'Saved configuration checklist. Connectivity must be checked separately.');
    [[setup.routers > 0, 'Register a router', 'network'],
     [setup.active_gateways.includes('MIKROTIK_ROUTER'), 'Select the default Hotspot router', 'network'],
     [setup.active_gateways.some(g => ['MPESA_DARAJA', 'AIRTEL_MONEY'].includes(g)), 'Configure payment credentials', 'gateways'],
     [setup.active_plans > 0, 'Create an active service plan', 'plans']]
        .forEach(([done, label, target]) => checklist.append(button((done ? '✓ ' : '○ ') + label, () => {
            state.view = target;
            getLoader()();
        }, true)));
    checklist.append(el('p', setup.embedded_workers
        ? 'Embedded workers enabled. Check individual jobs for results.'
        : 'Embedded workers are disabled. Separate worker processes must be running to process payments and provisioning.'));
    content.append(stats, checklist, p);
    return content;
}
