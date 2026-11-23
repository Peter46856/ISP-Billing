-- Append-only credit notes. An issued invoice is never edited: an approved
-- discount, goodwill credit, correction or write-off is a separate immutable
-- row that the invoice balance view subtracts from the outstanding amount.
CREATE TABLE IF NOT EXISTS billing_credit_notes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subscriber_id UUID NOT NULL REFERENCES subscribers(id),
  service_id UUID NOT NULL REFERENCES subscriber_services(id),
  invoice_id UUID NOT NULL REFERENCES billing_invoices(id),
  request_key VARCHAR(100) NOT NULL UNIQUE,
  request_hash VARCHAR(64) NOT NULL,
  category VARCHAR(20) NOT NULL CHECK (category IN ('GOODWILL','DISCOUNT','CORRECTION','WRITE_OFF')),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0 AND amount_minor <= 999999999999),
  reason VARCHAR(1000) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_billing_credit_notes_invoice ON billing_credit_notes(invoice_id);
CREATE INDEX IF NOT EXISTS idx_billing_credit_notes_subscriber ON billing_credit_notes(subscriber_id, created_at DESC);
DROP TRIGGER IF EXISTS trg_protect_billing_credit_note ON billing_credit_notes;
CREATE TRIGGER trg_protect_billing_credit_note BEFORE UPDATE OR DELETE ON billing_credit_notes
FOR EACH ROW EXECUTE FUNCTION protect_issued_invoice();

-- credited_minor is appended as the final view column so CREATE OR REPLACE
-- can upgrade an existing installation without changing column order.
CREATE OR REPLACE VIEW billing_invoice_balances AS
SELECT i.*, (COALESCE(a.paid, 0) - COALESCE(x.reversed, 0))::bigint AS paid_minor,
    (i.total_minor - LEAST(COALESCE(a.paid, 0) - COALESCE(x.reversed, 0) + COALESCE(c.credited, 0), i.total_minor))::bigint AS outstanding_minor,
    CASE WHEN LEAST(COALESCE(a.paid, 0) - COALESCE(x.reversed, 0) + COALESCE(c.credited, 0), i.total_minor) = i.total_minor THEN 'PAID'
         WHEN LEAST(COALESCE(a.paid, 0) - COALESCE(x.reversed, 0) + COALESCE(c.credited, 0), i.total_minor) > 0 THEN 'PARTIAL' ELSE 'UNPAID' END AS payment_status,
    COALESCE(c.credited, 0)::bigint AS credited_minor
FROM billing_invoices i
LEFT JOIN (
    SELECT invoice_id, SUM(amount_minor) AS paid FROM billing_allocations GROUP BY invoice_id
) a ON a.invoice_id = i.id
LEFT JOIN (
    SELECT invoice_id, SUM(amount_minor) AS reversed FROM billing_reversals WHERE kind = 'ALLOCATION' GROUP BY invoice_id
) x ON x.invoice_id = i.id
LEFT JOIN (
    SELECT invoice_id, SUM(amount_minor) AS credited FROM billing_credit_notes GROUP BY invoice_id
) c ON c.invoice_id = i.id;
