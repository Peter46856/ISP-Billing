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
