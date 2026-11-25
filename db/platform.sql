CREATE SCHEMA IF NOT EXISTS platform;
REVOKE ALL ON SCHEMA platform FROM PUBLIC;
CREATE TABLE IF NOT EXISTS platform.tenants (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 slug VARCHAR(63) NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
 name VARCHAR(200) NOT NULL,
 schema_name VARCHAR(40) NOT NULL UNIQUE CHECK (schema_name = 'public' OR schema_name ~ '^isp_[a-f0-9]{32}$'),
 status VARCHAR(12) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED')),
 legacy_config BOOLEAN NOT NULL DEFAULT FALSE,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS platform.users (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id UUID REFERENCES platform.tenants(id),
 username VARCHAR(100) NOT NULL UNIQUE CHECK (username = lower(username)),
 password_hash TEXT NOT NULL,
 role VARCHAR(20) NOT NULL CHECK (role IN ('SUPER_ADMIN','ISP_ADMIN','ISP_STAFF')),
 is_active BOOLEAN NOT NULL DEFAULT TRUE,
 token_version INTEGER NOT NULL DEFAULT 1,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 CHECK ((role = 'SUPER_ADMIN' AND tenant_id IS NULL) OR (role IN ('ISP_ADMIN','ISP_STAFF') AND tenant_id IS NOT NULL))
);
CREATE TABLE IF NOT EXISTS platform.audit_log (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), actor_id UUID REFERENCES platform.users(id),
 action VARCHAR(100) NOT NULL, resource_id UUID, details JSONB NOT NULL DEFAULT '{}',
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ISP_STAFF accounts have no implicit access; permissions are granted per user.
CREATE TABLE IF NOT EXISTS platform.user_permissions (
  user_id UUID NOT NULL REFERENCES platform.users(id) ON DELETE CASCADE,
  permission VARCHAR(60) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, permission)
);
CREATE INDEX IF NOT EXISTS idx_user_permissions_user ON platform.user_permissions(user_id);

ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS radius_token_hash VARCHAR(64);

CREATE TABLE IF NOT EXISTS platform.invitations (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 token_hash VARCHAR(64) NOT NULL UNIQUE,
 tenant_id UUID REFERENCES platform.tenants(id),
 target_user_id UUID REFERENCES platform.users(id),
 role VARCHAR(20) NOT NULL CHECK (role IN ('SUPER_ADMIN','ISP_ADMIN','ISP_STAFF')),
 expires_at TIMESTAMPTZ NOT NULL,
 used_at TIMESTAMPTZ,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 CHECK ((role='SUPER_ADMIN' AND tenant_id IS NULL) OR (role IN ('ISP_ADMIN','ISP_STAFF') AND tenant_id IS NOT NULL))
);

ALTER TABLE platform.invitations ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;

-- The owner assigns non-overlapping routed PPPoE ranges, independently of browser ISP hints.
CREATE TABLE IF NOT EXISTS platform.portal_networks (
 tenant_id UUID PRIMARY KEY REFERENCES platform.tenants(id),
 network CIDR NOT NULL UNIQUE CHECK(family(network)=4 AND
   (network <<= cidr '10.0.0.0/8' OR network <<= cidr '172.16.0.0/12' OR network <<= cidr '192.168.0.0/16')),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Platform-to-ISP commercial ledger. This is deliberately separate from
-- every ISP's subscriber ledger: an ISP must never be able to alter the
-- price or payment history of the software subscription it owes the owner.
CREATE TABLE IF NOT EXISTS platform.subscription_packages (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 name VARCHAR(100) NOT NULL UNIQUE,
 monthly_base_minor BIGINT NOT NULL CHECK (monthly_base_minor >= 0),
 hotspot_client_minor BIGINT NOT NULL CHECK (hotspot_client_minor >= 0),
 pppoe_client_minor BIGINT NOT NULL CHECK (pppoe_client_minor >= 0),
 grace_days INTEGER NOT NULL DEFAULT 7 CHECK (grace_days BETWEEN 0 AND 90),
 is_active BOOLEAN NOT NULL DEFAULT TRUE,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS platform.tenant_subscriptions (
 tenant_id UUID PRIMARY KEY REFERENCES platform.tenants(id),
 package_id UUID REFERENCES platform.subscription_packages(id),
 period_start DATE NOT NULL,
 period_end DATE NOT NULL,
 access_state VARCHAR(12) NOT NULL DEFAULT 'ACTIVE' CHECK (access_state IN ('ACTIVE','GRACE','READ_ONLY')),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 CHECK (period_end > period_start)
);

CREATE TABLE IF NOT EXISTS platform.subscription_invoices (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id UUID NOT NULL REFERENCES platform.tenants(id),
 package_id UUID NOT NULL REFERENCES platform.subscription_packages(id),
 invoice_number BIGSERIAL UNIQUE NOT NULL,
 period_start DATE NOT NULL,
 period_end DATE NOT NULL,
 issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 due_at TIMESTAMPTZ NOT NULL,
 base_minor BIGINT NOT NULL CHECK (base_minor >= 0),
 hotspot_clients INTEGER NOT NULL CHECK (hotspot_clients >= 0),
 hotspot_rate_minor BIGINT NOT NULL CHECK (hotspot_rate_minor >= 0),
 pppoe_clients INTEGER NOT NULL CHECK (pppoe_clients >= 0),
 pppoe_rate_minor BIGINT NOT NULL CHECK (pppoe_rate_minor >= 0),
 total_minor BIGINT NOT NULL CHECK (total_minor >= 0),
 paid_minor BIGINT NOT NULL DEFAULT 0 CHECK (paid_minor >= 0),
 status VARCHAR(12) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','PARTIAL','PAID','VOID')),
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 UNIQUE(tenant_id, period_start, period_end),
 CHECK (period_end > period_start),
 CHECK (paid_minor <= total_minor)
);
CREATE INDEX IF NOT EXISTS idx_platform_subscription_invoices_due
 ON platform.subscription_invoices(tenant_id, status, due_at);

CREATE TABLE IF NOT EXISTS platform.payment_gateways (
 provider_name VARCHAR(30) PRIMARY KEY CHECK (provider_name IN ('MPESA_DARAJA')),
 credentials_json JSONB NOT NULL,
 is_active BOOLEAN NOT NULL DEFAULT FALSE,
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS platform.payment_attempts (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 invoice_id UUID NOT NULL REFERENCES platform.subscription_invoices(id),
 tenant_id UUID NOT NULL REFERENCES platform.tenants(id),
 provider VARCHAR(30) NOT NULL CHECK (provider IN ('MPESA_DARAJA')),
 checkout_reference VARCHAR(100) NOT NULL UNIQUE,
 merchant_reference VARCHAR(100),
 phone VARCHAR(15) NOT NULL CHECK (phone ~ '^(2547|2541)[0-9]{8}$'),
 amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
 status VARCHAR(15) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SUCCESS','FAILED','TIMEOUT','REVERSED')),
 receipt_reference VARCHAR(100) UNIQUE,
 provider_result JSONB,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_platform_payment_attempts_invoice ON platform.payment_attempts(invoice_id,created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_payment_attempt_pending_invoice
 ON platform.payment_attempts(invoice_id) WHERE status='PENDING';

-- Durable inbox for platform (software-subscription) M-Pesa callbacks.
-- The HTTP route only stores and acknowledges; a worker settles the event so
-- a transient database or provider failure cannot lose a real payment.
CREATE TABLE IF NOT EXISTS platform.payment_events (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 provider VARCHAR(30) NOT NULL CHECK (provider IN ('MPESA_DARAJA')),
 payload_hash VARCHAR(64) NOT NULL,
 payload JSONB NOT NULL,
 status VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','PROCESSED','REVIEW')),
 attempts INTEGER NOT NULL DEFAULT 0,
 last_error TEXT,
 next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 processed_at TIMESTAMPTZ,
 UNIQUE(provider, payload_hash)
);
CREATE INDEX IF NOT EXISTS idx_platform_payment_events_due
 ON platform.payment_events(next_attempt_at) WHERE status='PENDING';

-- One platform-owned GenieACS NBI connection. Individual ISP administrators
-- never receive this credential; access is mediated through device ownership.
CREATE TABLE IF NOT EXISTS platform.acs_connection (
 singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
 base_url TEXT NOT NULL,
 username VARCHAR(200) NOT NULL,
 encrypted_password TEXT NOT NULL,
 is_active BOOLEAN NOT NULL DEFAULT FALSE,
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- CPE inventory is the physical device and its service assignment. The ACS
-- binding below is the management channel for that device, so a CPE can exist
-- without an active TR-069 binding and its identity survives re-mapping.
CREATE TABLE IF NOT EXISTS platform.cpe_devices (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id UUID NOT NULL REFERENCES platform.tenants(id),
 service_id UUID,
 label VARCHAR(200) NOT NULL,
 manufacturer VARCHAR(200),
 model VARCHAR(200),
 serial_number VARCHAR(200),
 assigned_at TIMESTAMPTZ,
 assigned_by UUID REFERENCES platform.users(id),
 archived_at TIMESTAMPTZ,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_cpe_devices_tenant ON platform.cpe_devices(tenant_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cpe_devices_active_service ON platform.cpe_devices(tenant_id, service_id)
 WHERE service_id IS NOT NULL AND archived_at IS NULL;

CREATE TABLE IF NOT EXISTS platform.acs_devices (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id UUID NOT NULL REFERENCES platform.tenants(id),
 service_id UUID NOT NULL,
 acs_device_id VARCHAR(512) NOT NULL UNIQUE,
 label VARCHAR(200) NOT NULL,
 manufacturer VARCHAR(200),
 model VARCHAR(200),
 serial_number VARCHAR(200),
 last_inform TIMESTAMPTZ,
 assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 assigned_by UUID REFERENCES platform.users(id),
 UNIQUE(tenant_id, service_id)
);
CREATE INDEX IF NOT EXISTS idx_platform_acs_devices_tenant ON platform.acs_devices(tenant_id, assigned_at DESC);
CREATE TABLE IF NOT EXISTS platform.acs_actions (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 device_id UUID NOT NULL REFERENCES platform.acs_devices(id),
 tenant_id UUID NOT NULL REFERENCES platform.tenants(id),
 requested_by UUID REFERENCES platform.users(id),
 action VARCHAR(20) NOT NULL CHECK (action IN ('REFRESH','REBOOT')),
 reason TEXT NOT NULL CHECK (length(reason) BETWEEN 10 AND 1000),
 acs_task_id VARCHAR(200),
 status VARCHAR(20) NOT NULL CHECK (status IN ('QUEUED','COMPLETED','FAILED')),
 error_message TEXT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 completed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_platform_acs_actions_device ON platform.acs_actions(device_id, created_at DESC);

-- A CPE mapping may be archived after it has action history, and the physical
-- device can then be mapped again. Uniqueness only applies to live mappings.
ALTER TABLE platform.acs_devices ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
ALTER TABLE platform.acs_devices ADD COLUMN IF NOT EXISTS cpe_id UUID REFERENCES platform.cpe_devices(id);
ALTER TABLE platform.acs_devices ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE platform.acs_devices ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE INDEX IF NOT EXISTS idx_platform_acs_devices_cpe ON platform.acs_devices(cpe_id);
ALTER TABLE platform.acs_devices DROP CONSTRAINT IF EXISTS acs_devices_acs_device_id_key;
ALTER TABLE platform.acs_devices DROP CONSTRAINT IF EXISTS acs_devices_tenant_id_service_id_key;
CREATE UNIQUE INDEX IF NOT EXISTS idx_acs_devices_active_acs ON platform.acs_devices(acs_device_id) WHERE archived_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_acs_devices_active_service ON platform.acs_devices(tenant_id, service_id) WHERE archived_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_acs_devices_active_cpe ON platform.acs_devices(cpe_id) WHERE cpe_id IS NOT NULL AND archived_at IS NULL;

-- Backfill the inventory row for mappings created before the split. Existing
-- bindings keep their IDs and history; only the new cpe_id link is added.
DO $$
DECLARE binding RECORD; cpe UUID;
BEGIN
    FOR binding IN SELECT * FROM platform.acs_devices WHERE cpe_id IS NULL LOOP
        INSERT INTO platform.cpe_devices
            (tenant_id, service_id, label, manufacturer, model, serial_number, assigned_at, assigned_by, archived_at, created_at, updated_at)
        VALUES
            (binding.tenant_id, binding.service_id, binding.label, binding.manufacturer, binding.model,
             binding.serial_number, binding.assigned_at, binding.assigned_by, binding.archived_at,
             COALESCE(binding.assigned_at, NOW()), NOW())
        RETURNING id INTO cpe;
        UPDATE platform.acs_devices SET cpe_id = cpe WHERE id = binding.id;
    END LOOP;
END $$;


-- Manual and administrative blocks are independent. Invoice arrears never
-- set either flag and therefore never remove an ISP from worker passes.
CREATE TABLE IF NOT EXISTS platform.tenant_restrictions (
 tenant_id UUID PRIMARY KEY REFERENCES platform.tenants(id),
 manual_hold BOOLEAN NOT NULL DEFAULT FALSE,
 admin_disabled BOOLEAN NOT NULL DEFAULT FALSE,
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Recorded notices only. No email or SMS is sent.
CREATE TABLE IF NOT EXISTS platform.dunning_notices (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id UUID NOT NULL REFERENCES platform.tenants(id),
 invoice_id UUID NOT NULL REFERENCES platform.subscription_invoices(id),
 stage VARCHAR(12) NOT NULL CHECK (stage IN ('GRACE', 'DUE_SOON', 'OVERDUE')),
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 UNIQUE (invoice_id, stage)
);
CREATE INDEX IF NOT EXISTS idx_platform_dunning_notices_tenant ON platform.dunning_notices(tenant_id, created_at DESC);

-- Notification delivery is an outbox, not a direct side effect of billing.
-- A provider adapter must claim and deliver QUEUED entries later; this keeps
-- financial state durable even when a messaging provider is unavailable.
CREATE TABLE IF NOT EXISTS platform.notification_contacts (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id UUID NOT NULL REFERENCES platform.tenants(id),
 channel VARCHAR(12) NOT NULL CHECK (channel IN ('SMS','WHATSAPP','EMAIL')),
 destination VARCHAR(254) NOT NULL,
 is_active BOOLEAN NOT NULL DEFAULT TRUE,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 UNIQUE(tenant_id, channel, destination)
);
CREATE INDEX IF NOT EXISTS idx_platform_notification_contacts_tenant ON platform.notification_contacts(tenant_id) WHERE is_active=TRUE;
CREATE TABLE IF NOT EXISTS platform.notification_outbox (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id UUID NOT NULL REFERENCES platform.tenants(id),
 invoice_id UUID NOT NULL REFERENCES platform.subscription_invoices(id),
 notice_id UUID NOT NULL REFERENCES platform.dunning_notices(id),
 contact_id UUID NOT NULL REFERENCES platform.notification_contacts(id),
 channel VARCHAR(12) NOT NULL CHECK (channel IN ('SMS','WHATSAPP','EMAIL')),
 recipient VARCHAR(254) NOT NULL,
 subject VARCHAR(200),
 message TEXT NOT NULL CHECK (length(message) BETWEEN 1 AND 1000),
 status VARCHAR(15) NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED','SENT','FAILED','SKIPPED')),
 provider_reference VARCHAR(200),
 error_message TEXT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 delivered_at TIMESTAMPTZ,
 UNIQUE(notice_id, contact_id)
);
CREATE INDEX IF NOT EXISTS idx_platform_notification_outbox_due ON platform.notification_outbox(status,created_at) WHERE status='QUEUED';
ALTER TABLE platform.notification_outbox DROP CONSTRAINT IF EXISTS platform_notification_outbox_status_check;
ALTER TABLE platform.notification_outbox ADD CONSTRAINT platform_notification_outbox_status_check CHECK (status IN ('QUEUED','PROCESSING','SENT','FAILED','SKIPPED'));
CREATE TABLE IF NOT EXISTS platform.notification_gateways (
 provider_name VARCHAR(40) PRIMARY KEY CHECK (provider_name IN ('AFRICAS_TALKING_SMS')),
 credentials_json JSONB NOT NULL,
 is_active BOOLEAN NOT NULL DEFAULT FALSE,
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS platform.whatsapp_cloud_gateway (
 singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
 api_base_url TEXT NOT NULL,
 phone_number_id VARCHAR(64) NOT NULL,
 encrypted_access_token TEXT NOT NULL,
 template_name VARCHAR(512) NOT NULL,
 template_language VARCHAR(35) NOT NULL,
 is_active BOOLEAN NOT NULL DEFAULT FALSE,
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);


-- Platform parity additions (kept in sync with db/migrations/platform/0002_entity_parity.sql).

-- Platform-side parity: staff login tracking, immutable audit records and an
-- append-only subscription settlement ledger.

CREATE OR REPLACE FUNCTION platform.prevent_parity_mutation() RETURNS TRIGGER AS $$
BEGIN RAISE EXCEPTION 'This record is immutable'; END;
$$ LANGUAGE plpgsql;

ALTER TABLE platform.users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;

DROP TRIGGER IF EXISTS trg_protect_platform_audit_log ON platform.audit_log;
CREATE TRIGGER trg_protect_platform_audit_log BEFORE UPDATE OR DELETE ON platform.audit_log
FOR EACH ROW EXECUTE FUNCTION platform.prevent_parity_mutation();

-- A settled platform subscription invoice is never edited in place. Receipts
-- are appended and the balance/payment status are derived from those rows.
CREATE TABLE IF NOT EXISTS platform.subscription_receipts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES platform.tenants(id),
  invoice_id UUID NOT NULL REFERENCES platform.subscription_invoices(id) ON DELETE RESTRICT,
  request_key VARCHAR(140) NOT NULL UNIQUE,
  provider_reference VARCHAR(200) NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0 AND amount_minor <= 999999999999),
  currency VARCHAR(3) NOT NULL DEFAULT 'KES' CHECK (currency = 'KES'),
  payment_method VARCHAR(40) NOT NULL DEFAULT 'MPESA_DARAJA',
  received_by VARCHAR(100),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_subscription_receipts_invoice ON platform.subscription_receipts(invoice_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_subscription_receipts_tenant ON platform.subscription_receipts(tenant_id, created_at DESC);
DROP TRIGGER IF EXISTS trg_protect_subscription_receipt ON platform.subscription_receipts;
CREATE TRIGGER trg_protect_subscription_receipt BEFORE UPDATE OR DELETE ON platform.subscription_receipts
FOR EACH ROW EXECUTE FUNCTION platform.prevent_parity_mutation();

CREATE OR REPLACE VIEW platform.subscription_invoice_balances AS
SELECT i.id, i.tenant_id, i.package_id, i.period_start, i.period_end, i.due_at,
    i.base_minor, i.hotspot_clients, i.hotspot_rate_minor,
    i.pppoe_clients, i.pppoe_rate_minor, i.total_minor, i.created_at,
    i.status AS legacy_status,
    COALESCE(r.paid_minor, 0)::bigint AS paid_minor,
    (i.total_minor - LEAST(COALESCE(r.paid_minor, 0), i.total_minor))::bigint AS outstanding_minor,
    CASE WHEN LEAST(COALESCE(r.paid_minor, 0), i.total_minor) = i.total_minor THEN 'PAID'
         WHEN LEAST(COALESCE(r.paid_minor, 0), i.total_minor) > 0 THEN 'PARTIAL'
         ELSE 'UNPAID'
    END AS payment_status
FROM platform.subscription_invoices i
LEFT JOIN (
  SELECT invoice_id, SUM(amount_minor) AS paid_minor
  FROM platform.subscription_receipts GROUP BY invoice_id
) r ON r.invoice_id = i.id;

DROP TRIGGER IF EXISTS trg_protect_platform_subscription_invoice ON platform.subscription_invoices;
CREATE TRIGGER trg_protect_platform_subscription_invoice
BEFORE UPDATE OR DELETE ON platform.subscription_invoices
FOR EACH ROW EXECUTE FUNCTION platform.prevent_parity_mutation();

