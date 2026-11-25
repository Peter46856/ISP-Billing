'use strict';

const { registryQuery, registryTransaction } = require('../db');
const { reachedStages } = require('./restrictions');

const id = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9-]{36}$/i.test(value);
const minor = value => Number.isSafeInteger(value) && value >= 0 && value <= 1000000000000;
const problem = (message, status = 400) => Object.assign(new Error(message), { status });
const schemaName = value => {
    if (!/^isp_[a-f0-9]{32}$/.test(value) && value !== 'public') throw new Error('Invalid tenant schema.');
    return '"' + value + '"';
};
const nextMonth = value => {
    const date = new Date(value + 'T00:00:00.000Z');
    return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate())).toISOString().slice(0, 10);
};
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });

function packageInput(body) {
    const data = body || {};
    if (typeof data.name !== 'string' || !data.name.trim() || data.name.trim().length > 100 ||
        !minor(data.monthly_base_minor) || !minor(data.hotspot_client_minor) || !minor(data.pppoe_client_minor) ||
        data.monthly_base_minor % 100 !== 0 || data.hotspot_client_minor % 100 !== 0 || data.pppoe_client_minor % 100 !== 0 ||
        !Number.isInteger(data.grace_days) || data.grace_days < 0 || data.grace_days > 90 || typeof data.is_active !== 'boolean') {
        throw problem('Provide a package name, non-negative KES minor-unit prices, 0-90 grace days, and active status.');
    }
    return { ...data, name: data.name.trim() };
}

async function listPackages() {
    return (await registryQuery(`SELECT id,name,monthly_base_minor::text,hotspot_client_minor::text,pppoe_client_minor::text,
        grace_days,is_active,created_at,updated_at FROM platform.subscription_packages ORDER BY is_active DESC,name`)).rows;
}

async function savePackage(body, actor, packageId) {
    const data = packageInput(body);
    if (packageId && !id(packageId)) throw problem('Invalid package.');
    return registryTransaction(async client => {
        const result = packageId
            ? await client.query(`UPDATE platform.subscription_packages SET name=$1,monthly_base_minor=$2,hotspot_client_minor=$3,
                pppoe_client_minor=$4,grace_days=$5,is_active=$6,updated_at=NOW() WHERE id=$7
                RETURNING id,name,monthly_base_minor::text,hotspot_client_minor::text,pppoe_client_minor::text,grace_days,is_active`,
            [data.name, data.monthly_base_minor, data.hotspot_client_minor, data.pppoe_client_minor, data.grace_days, data.is_active, packageId])
            : await client.query(`INSERT INTO platform.subscription_packages(name,monthly_base_minor,hotspot_client_minor,pppoe_client_minor,grace_days,is_active)
                VALUES($1,$2,$3,$4,$5,$6) RETURNING id,name,monthly_base_minor::text,hotspot_client_minor::text,pppoe_client_minor::text,grace_days,is_active`,
            [data.name, data.monthly_base_minor, data.hotspot_client_minor, data.pppoe_client_minor, data.grace_days, data.is_active]);
        if (!result.rowCount) throw problem('Package not found.', 404);
        await client.query(`INSERT INTO platform.audit_log(actor_id,action,resource_id,details) VALUES($1,$2,$3,$4)`,
            [actor, packageId ? 'UPDATE_SUBSCRIPTION_PACKAGE' : 'CREATE_SUBSCRIPTION_PACKAGE', result.rows[0].id, JSON.stringify({ name: data.name })]);
        return result.rows[0];
    });
}

async function usage(client, schema) {
    const qualified = schemaName(schema);
    // A Hotspot client is an unexpired, active voucher; PPPoE is an active service.
    // Count a subscriber once per access type so duplicate vouchers do not double-charge.
    const result = await client.query(`SELECT
      (SELECT COUNT(DISTINCT COALESCE(service_id,id))::int FROM ${qualified}.hotspot_users
       WHERE is_active=TRUE AND expires_at > NOW()) AS hotspot_clients,
      (SELECT COUNT(*)::int FROM ${qualified}.subscriber_services
       WHERE access_type='PPPOE' AND status='ACTIVE') AS pppoe_clients`);
    return result.rows[0];
}

async function issueInvoice(client, tenantId, schema, subscription, actor) {
    const pkg = (await client.query(`SELECT * FROM platform.subscription_packages WHERE id=$1 FOR SHARE`, [subscription.package_id])).rows[0];
    if (!pkg || !pkg.is_active) throw problem('The assigned package is unavailable. Assign an active package before issuing an invoice.', 409);
    const already = await client.query('SELECT id FROM platform.subscription_invoices WHERE tenant_id=$1 AND period_start=$2 AND period_end=$3', [tenantId, subscription.period_start, subscription.period_end]);
    if (already.rowCount) return already.rows[0];
    const counts = await usage(client, schema);
    const total = BigInt(pkg.monthly_base_minor) + BigInt(counts.hotspot_clients) * BigInt(pkg.hotspot_client_minor) + BigInt(counts.pppoe_clients) * BigInt(pkg.pppoe_client_minor);
    const due = new Date(subscription.period_start + 'T00:00:00.000Z'); due.setUTCDate(due.getUTCDate() + pkg.grace_days);
    const result = await client.query(`INSERT INTO platform.subscription_invoices(tenant_id,package_id,period_start,period_end,due_at,base_minor,hotspot_clients,hotspot_rate_minor,pppoe_clients,pppoe_rate_minor,total_minor)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`, [tenantId, pkg.id, subscription.period_start, subscription.period_end, due, pkg.monthly_base_minor, counts.hotspot_clients, pkg.hotspot_client_minor, counts.pppoe_clients, pkg.pppoe_client_minor, total.toString()]);
    await client.query(`INSERT INTO platform.audit_log(actor_id,action,resource_id,details) VALUES($1,'ISSUE_PLATFORM_INVOICE',$2,$3)`,
        [actor, result.rows[0].id, JSON.stringify({ tenant_id: tenantId, period_start: subscription.period_start, period_end: subscription.period_end })]);
    return result.rows[0];
}

async function assignPackage(tenantId, body, actor) {
    if (!id(tenantId) || !id(body?.package_id)) throw problem('Choose a valid ISP and package.');
    return registryTransaction(async client => {
        const tenant = (await client.query('SELECT id,schema_name FROM platform.tenants WHERE id=$1 FOR UPDATE', [tenantId])).rows[0];
        if (!tenant) throw problem('ISP not found.', 404);
        const pkg = (await client.query('SELECT id FROM platform.subscription_packages WHERE id=$1 AND is_active=TRUE', [body.package_id])).rows[0];
        if (!pkg) throw problem('Choose an active package.', 409);
        const start = today(), end = nextMonth(start);
        const result = await client.query(`INSERT INTO platform.tenant_subscriptions(tenant_id,package_id,period_start,period_end,access_state)
          VALUES($1,$2,$3,$4,'ACTIVE') ON CONFLICT(tenant_id) DO UPDATE SET package_id=EXCLUDED.package_id,period_start=EXCLUDED.period_start,period_end=EXCLUDED.period_end,access_state='ACTIVE',updated_at=NOW()
          RETURNING *`, [tenantId, pkg.id, start, end]);
        await client.query(`INSERT INTO platform.audit_log(actor_id,action,resource_id,details) VALUES($1,'ASSIGN_SUBSCRIPTION_PACKAGE',$2,$3)`, [actor, tenantId, JSON.stringify({ package_id: pkg.id })]);
        const invoice = await issueInvoice(client, tenantId, tenant.schema_name, result.rows[0], actor);
        return { ...result.rows[0], invoice_id: invoice.id };
    });
}

async function accessForTenant(tenantId) {
    if (!tenantId) return { state: 'ACTIVE', subscription: null };
    const sub = (await registryQuery(`SELECT s.*,p.grace_days,p.name AS package_name FROM platform.tenant_subscriptions s
        LEFT JOIN platform.subscription_packages p ON p.id=s.package_id WHERE s.tenant_id=$1`, [tenantId])).rows[0];
    if (!sub || !sub.package_id) return { state: 'ACTIVE', subscription: null };
    const unpaid = (await registryQuery(`SELECT due_at FROM platform.subscription_invoice_balances
        WHERE tenant_id=$1 AND payment_status IN ('UNPAID','PARTIAL') AND legacy_status <> 'VOID'
        ORDER BY due_at,id LIMIT 1`, [tenantId])).rows[0];
    const state = unpaid && new Date(unpaid.due_at).getTime() < Date.now() ? 'READ_ONLY' : unpaid ? 'GRACE' : 'ACTIVE';
    return { state, subscription: { ...sub, access_state: state } };
}

async function listInvoices(tenantId) {
    if (!id(tenantId)) throw problem('Invalid ISP.');
    // Derived payment state keeps issued invoices immutable: receipts are
    // appended and every balance/status is calculated from them.
    return (await registryQuery(`SELECT id,invoice_number,period_start,period_end,issued_at,due_at,base_minor::text,hotspot_clients,hotspot_rate_minor::text,
      pppoe_clients,pppoe_rate_minor::text,total_minor::text,paid_minor::text,outstanding_minor::text,
      payment_status AS status, legacy_status FROM platform.subscription_invoice_balances
      WHERE tenant_id=$1 ORDER BY period_start DESC,id DESC LIMIT 100`, [tenantId])).rows;
}

async function issueCurrentInvoice(tenantId, actor) {
    if (!id(tenantId)) throw problem('Invalid ISP.');
    return registryTransaction(async client => {
        const row = (await client.query(`SELECT s.*,t.schema_name FROM platform.tenant_subscriptions s JOIN platform.tenants t ON t.id=s.tenant_id
          WHERE s.tenant_id=$1 FOR UPDATE`, [tenantId])).rows[0];
        if (!row) throw problem('Assign a package to this ISP first.', 409);
        return issueInvoice(client, tenantId, row.schema_name, row, actor);
    });
}

async function listNotices(tenantId) {
    if (!id(tenantId)) return [];
    return (await registryQuery(`SELECT n.stage, n.created_at, i.invoice_number, i.due_at
        FROM platform.dunning_notices n JOIN platform.subscription_invoices i ON i.id = n.invoice_id
        WHERE n.tenant_id = $1 ORDER BY n.created_at DESC, n.stage LIMIT 20`, [tenantId])).rows;
}

async function recordDunningNotices(client, asOf) {
    const invoices = (await client.query(`SELECT id, tenant_id, due_at::date::text AS due_on
        FROM platform.subscription_invoice_balances
        WHERE payment_status IN ('UNPAID', 'PARTIAL') AND legacy_status <> 'VOID'`)).rows;
    let recorded = 0;
    for (const invoice of invoices) {
        for (const stage of reachedStages(invoice.due_on, asOf)) {
            const inserted = await client.query(`INSERT INTO platform.dunning_notices (tenant_id, invoice_id, stage)
                VALUES ($1, $2, $3) ON CONFLICT (invoice_id, stage) DO NOTHING`, [invoice.tenant_id, invoice.id, stage]);
            recorded += inserted.rowCount;
        }
    }
    return recorded;
}

async function tenantSummary(tenantId) {
    const access = await accessForTenant(tenantId);
    const invoices = await listInvoices(tenantId);
    const notices = await listNotices(tenantId);
    const unpaid = invoices.filter(row => ['UNPAID', 'PARTIAL'].includes(row.status));
    return { access_state: access.state, subscription: access.subscription && { package_name: access.subscription.package_name, period_start: access.subscription.period_start, period_end: access.subscription.period_end }, invoices, notices, amount_due_minor: unpaid.reduce((sum, row) => sum + (BigInt(row.total_minor) - BigInt(row.paid_minor)), 0n).toString() };
}

async function runPlatformBillingPass() {
    const current = today();
    return registryTransaction(async client => {
        const subscriptions = (await client.query(`SELECT s.*,t.schema_name FROM platform.tenant_subscriptions s
            JOIN platform.tenants t ON t.id=s.tenant_id WHERE s.package_id IS NOT NULL AND s.period_end <= $1
            ORDER BY s.period_end,s.tenant_id FOR UPDATE OF s`, [current])).rows;
        let issued = 0;
        for (const sub of subscriptions) {
            let start = sub.period_start, end = sub.period_end;
            while (end <= current) {
                start = end; end = nextMonth(end);
                const updated = (await client.query(`UPDATE platform.tenant_subscriptions SET period_start=$1,period_end=$2,updated_at=NOW()
                    WHERE tenant_id=$3 RETURNING *`, [start, end, sub.tenant_id])).rows[0];
                await issueInvoice(client, sub.tenant_id, sub.schema_name, updated, null);
                issued += 1;
            }
        }
        await recordDunningNotices(client, current);
        await require('./platformNotifications').queueDunningOutbox(client);
        return issued;
    });
}

module.exports = { listPackages, savePackage, assignPackage, listInvoices, issueCurrentInvoice, tenantSummary, accessForTenant, runPlatformBillingPass };
