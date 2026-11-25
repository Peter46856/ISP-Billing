-- Entity-model parity for tenant ISP workspaces.
-- All additions are backward compatible: existing single-charge invoices,
-- voucher plans and customer rows remain valid without backfill guessing.

CREATE OR REPLACE FUNCTION prevent_parity_mutation() RETURNS TRIGGER AS $$
BEGIN RAISE EXCEPTION 'This record is immutable'; END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION set_parity_updated_at() RETURNS TRIGGER AS $$
BEGIN NEW.updated_at = NOW(); RETURN NEW; END;
$$ LANGUAGE plpgsql;

-- ---------------------------------------------------------------------
-- Customer
-- ---------------------------------------------------------------------
ALTER TABLE subscribers
  ADD COLUMN IF NOT EXISTS address_line1 VARCHAR(200),
  ADD COLUMN IF NOT EXISTS address_line2 VARCHAR(200),
  ADD COLUMN IF NOT EXISTS city VARCHAR(100),
  ADD COLUMN IF NOT EXISTS county VARCHAR(100),
  ADD COLUMN IF NOT EXISTS postal_code VARCHAR(20),
  ADD COLUMN IF NOT EXISTS status VARCHAR(20),
  ADD COLUMN IF NOT EXISTS join_date DATE;

UPDATE subscribers SET status = 'ACTIVE' WHERE status IS NULL;
UPDATE subscribers SET join_date = created_at::date WHERE join_date IS NULL;
ALTER TABLE subscribers ALTER COLUMN status SET DEFAULT 'ACTIVE';
ALTER TABLE subscribers ALTER COLUMN status SET NOT NULL;
ALTER TABLE subscribers ALTER COLUMN join_date SET DEFAULT CURRENT_DATE;
ALTER TABLE subscribers ALTER COLUMN join_date SET NOT NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'subscribers_status_check') THEN
    ALTER TABLE subscribers ADD CONSTRAINT subscribers_status_check
      CHECK (status IN ('ACTIVE', 'INACTIVE', 'EXPIRED'));
  END IF;
END $$;

-- ---------------------------------------------------------------------
-- Plan and connection aliases
-- ---------------------------------------------------------------------
ALTER TABLE pricing_plans
  ADD COLUMN IF NOT EXISTS validity_days INTEGER,
  ADD COLUMN IF NOT EXISTS bandwidth_limit_kbps BIGINT;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pricing_plans_validity_days_check') THEN
    ALTER TABLE pricing_plans ADD CONSTRAINT pricing_plans_validity_days_check
      CHECK (validity_days IS NULL OR validity_days > 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pricing_plans_bandwidth_limit_check') THEN
    ALTER TABLE pricing_plans ADD CONSTRAINT pricing_plans_bandwidth_limit_check
      CHECK (bandwidth_limit_kbps IS NULL OR bandwidth_limit_kbps > 0);
  END IF;
END $$;

ALTER TABLE subscriber_services
  ADD COLUMN IF NOT EXISTS ip_address INET,
  ADD COLUMN IF NOT EXISTS expire_date DATE;
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'subscriber_services' AND column_name = 'connection_type'
  ) THEN
    ALTER TABLE subscriber_services
      ADD COLUMN connection_type VARCHAR(20) GENERATED ALWAYS AS (access_type) STORED;
  END IF;
END $$;

-- Requested field names are exposed without breaking the existing internal
-- schema. The PPPoE password column remains encrypted at rest.
CREATE OR REPLACE VIEW service_connections AS
SELECT s.id,
    s.subscriber_id AS customer_id,
    s.plan_id AS package_id,
    s.service_reference,
    s.access_type,
    s.connection_type,
    c.username AS pppoe_id,
    c.encrypted_password AS pppoe_password,
    s.ip_address,
    s.expire_date,
    s.status,
    s.created_at AS start_date,
    s.archived_at
FROM subscriber_services s
LEFT JOIN service_network_configs c ON c.service_id = s.id;

-- ---------------------------------------------------------------------
-- Immutability-safe ledger additions
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS billing_invoice_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id UUID NOT NULL REFERENCES billing_invoices(id) ON DELETE RESTRICT,
  line_no INTEGER NOT NULL CHECK (line_no > 0),
  description VARCHAR(500) NOT NULL CHECK (length(trim(description)) > 0),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price_minor BIGINT NOT NULL CHECK (unit_price_minor >= 0),
  total_minor BIGINT NOT NULL CHECK (total_minor = quantity * unit_price_minor),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (invoice_id, line_no)
);
CREATE INDEX IF NOT EXISTS idx_billing_invoice_items_invoice ON billing_invoice_items(invoice_id, line_no);
DROP TRIGGER IF EXISTS trg_protect_billing_invoice_item ON billing_invoice_items;
CREATE TRIGGER trg_protect_billing_invoice_item BEFORE UPDATE OR DELETE ON billing_invoice_items
FOR EACH ROW EXECUTE FUNCTION prevent_parity_mutation();

ALTER TABLE billing_receipts
  ADD COLUMN IF NOT EXISTS payment_method VARCHAR(40),
  ADD COLUMN IF NOT EXISTS received_by VARCHAR(100);
UPDATE billing_receipts SET payment_method = CASE source
    WHEN 'CASH_MANUAL' THEN 'CASH'
    WHEN 'TRANSACTION' THEN 'MOBILE_MONEY'
    WHEN 'MPESA_C2B' THEN 'MPESA_C2B'
    ELSE 'OTHER'
  END WHERE payment_method IS NULL;
ALTER TABLE billing_receipts ALTER COLUMN payment_method SET DEFAULT 'UNSPECIFIED';
ALTER TABLE billing_receipts ALTER COLUMN payment_method SET NOT NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'billing_receipts_payment_method_check') THEN
    ALTER TABLE billing_receipts ADD CONSTRAINT billing_receipts_payment_method_check
      CHECK (length(trim(payment_method)) > 0 AND length(payment_method) <= 40);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS expenses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  category VARCHAR(50) NOT NULL CHECK (length(trim(category)) > 0),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0 AND amount_minor <= 999999999999),
  expense_date DATE NOT NULL,
  description VARCHAR(1000) NOT NULL CHECK (length(trim(description)) > 0),
  recorded_by VARCHAR(100),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(expense_date DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_expenses_category ON expenses(category, expense_date DESC);
DROP TRIGGER IF EXISTS trg_protect_expense ON expenses;
CREATE TRIGGER trg_protect_expense BEFORE UPDATE OR DELETE ON expenses
FOR EACH ROW EXECUTE FUNCTION prevent_parity_mutation();

-- Derived customer ledger. Balances remain view-derived; no mutable running
-- total is stored, and reversals/credits flow through the existing views.
CREATE OR REPLACE VIEW billing_customer_balances AS
WITH activity AS (
  SELECT subscriber_id, issued_at AS occurred_at FROM billing_invoices
  UNION ALL SELECT subscriber_id, created_at FROM billing_receipts
  UNION ALL SELECT subscriber_id, created_at FROM billing_credit_notes
  UNION ALL SELECT i.subscriber_id, a.created_at FROM billing_allocations a
    JOIN billing_invoices i ON i.id = a.invoice_id
  UNION ALL SELECT i.subscriber_id, r.created_at FROM billing_reversals r
    JOIN billing_invoices i ON i.id = r.invoice_id
)
SELECT s.id AS customer_id,
    COALESCE((SELECT SUM(b.outstanding_minor) FROM billing_invoice_balances b
      WHERE b.subscriber_id = s.id), 0)::bigint AS running_balance_minor,
    COALESCE((SELECT SUM(b.outstanding_minor) FROM billing_invoice_balances b
      WHERE b.subscriber_id = s.id), 0)::bigint AS running_balance,
    (SELECT MAX(a.occurred_at) FROM activity a WHERE a.subscriber_id = s.id) AS last_updated
FROM subscribers s;

-- ---------------------------------------------------------------------
-- Operations and support
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS support_tickets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subscriber_id UUID NOT NULL REFERENCES subscribers(id) ON DELETE RESTRICT,
  subject VARCHAR(200) NOT NULL CHECK (length(trim(subject)) > 0),
  description TEXT NOT NULL CHECK (length(trim(description)) BETWEEN 10 AND 5000),
  status VARCHAR(20) NOT NULL DEFAULT 'OPEN'
    CHECK (status IN ('OPEN', 'PENDING', 'RESOLVED', 'CLOSED')),
  assigned_to VARCHAR(100),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  close_reason VARCHAR(1000),
  archived_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_support_tickets_subscriber ON support_tickets(subscriber_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_support_tickets_status ON support_tickets(status, created_at DESC);
DROP TRIGGER IF EXISTS trg_support_tickets_updated_at ON support_tickets;
CREATE TRIGGER trg_support_tickets_updated_at BEFORE UPDATE ON support_tickets
FOR EACH ROW EXECUTE FUNCTION set_parity_updated_at();

CREATE TABLE IF NOT EXISTS support_ticket_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id UUID NOT NULL REFERENCES support_tickets(id) ON DELETE RESTRICT,
  author VARCHAR(100) NOT NULL,
  body TEXT NOT NULL CHECK (length(trim(body)) BETWEEN 1 AND 5000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_support_ticket_messages_ticket ON support_ticket_messages(ticket_id, created_at);
DROP TRIGGER IF EXISTS trg_protect_support_ticket_message ON support_ticket_messages;
CREATE TRIGGER trg_protect_support_ticket_message BEFORE UPDATE OR DELETE ON support_ticket_messages
FOR EACH ROW EXECUTE FUNCTION prevent_parity_mutation();

CREATE TABLE IF NOT EXISTS traffic_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  nas_id UUID REFERENCES network_access_servers(id) ON DELETE SET NULL,
  service_id UUID NOT NULL REFERENCES subscriber_services(id) ON DELETE RESTRICT,
  subscriber_id UUID NOT NULL REFERENCES subscribers(id) ON DELETE RESTRICT,
  occurred_at TIMESTAMPTZ NOT NULL,
  bytes_in NUMERIC(20,0) NOT NULL CHECK (bytes_in >= 0),
  bytes_out NUMERIC(20,0) NOT NULL CHECK (bytes_out >= 0),
  event_fingerprint VARCHAR(64) NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_traffic_logs_service ON traffic_logs(service_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_traffic_logs_subscriber ON traffic_logs(subscriber_id, occurred_at DESC);

-- ---------------------------------------------------------------------
-- Audit logs are append-only at the database level.
-- ---------------------------------------------------------------------
DROP TRIGGER IF EXISTS trg_protect_admin_audit_log ON admin_audit_log;
CREATE TRIGGER trg_protect_admin_audit_log BEFORE UPDATE OR DELETE ON admin_audit_log
FOR EACH ROW EXECUTE FUNCTION prevent_parity_mutation();
