export const $ = id => document.getElementById(id);
export const platformMode = window.location.pathname.startsWith('/platform');

export const titles = {
    overview: platformMode ? 'Platform overview' : 'Operations overview',
    tenants: 'ISP tenants', 'network-visibility': 'Network visibility',
    users: 'Administrator accounts', packages: 'Software packages',
    'platform-billing': 'ISP billing', notifications: 'Notifications',
    collection: 'M-Pesa collection', acs: 'CPE, TR-069 & ACS',
    subscribers: 'Subscribers', 'support-tickets': 'Support tickets',
    plans: 'Service plans', billing: 'Invoices & receipts',
    'customer-balances': 'Customer balances', expenses: 'Expenses & P&L',
    transactions: 'Payments', reports: 'Reports & exports',
    staff: 'Staff & permissions', network: 'Routers & network',
    'traffic-logs': 'Traffic log', gateways: 'Payment settings',
    paybill: 'PayBill receipts', subscription: 'Software subscription',
    cpe: 'CPE management', fraud: 'Fraud review', exceptions: 'Payment exceptions',
};

export const viewPermission = {
    subscribers: 'subscribers.read', 'support-tickets': 'subscribers.read', plans: 'plans.read',
    billing: 'billing.read', 'customer-balances': 'billing.read', expenses: 'billing.read',
    transactions: 'payments.read', reports: 'reports.read', paybill: 'payments.read',
    exceptions: 'payments.read', fraud: 'network.read', network: 'network.read',
    'traffic-logs': 'network.read', cpe: 'cpe.read', gateways: 'settings.read',
    subscription: 'billing.read',
};

// Shared session and view state. Each module mutates properties on this object
// rather than hidden closure variables, so state transitions are explicit.
export const state = {
    token: '',
    view: 'overview',
    epoch: 0,
    offset: 0,
    subscriberId: '',
    selectedTenantId: '',
    reportFrom: '',
    reportTo: '',
    expenseFrom: '',
    expenseTo: '',
    sessionRole: '',
    sessionPermissions: [],
    sessionCapabilities: [],
    noAccess: false,
    saving: false,
    arrayFields: new Set(),
    showArchived: { subscribers: false, plans: false, routers: false, cpe: false },
    invitationLinks: new Map(),
};
