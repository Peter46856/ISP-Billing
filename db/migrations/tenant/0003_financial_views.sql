-- Final read models for entity parity. These do not change any issued record:
-- receipt metadata is exposed through the existing balance view, and the P&L
-- view is derived from immutable receipts, reversals and expense entries.

-- Rebuild rather than CREATE OR REPLACE: the two new metadata columns are not
-- at the end of the original view's column list.
DROP VIEW IF EXISTS billing_receipt_balances;
CREATE VIEW billing_receipt_balances AS
SELECT r.id, r.subscriber_id, r.source, r.external_reference, r.transaction_id,
    r.amount_minor, r.currency, r.reason, r.payment_method, r.received_by, r.created_at,
    (COALESCE(a.allocated, 0) - COALESCE(v.allocated_reversed, 0))::bigint AS allocated_minor,
    (r.amount_minor - COALESCE(a.allocated, 0) + COALESCE(v.allocated_reversed, 0) - COALESCE(v.receipt_reversed, 0))::bigint AS unallocated_minor,
    r.target_invoice_id,
    (COALESCE(v.allocated_reversed, 0) + COALESCE(v.receipt_reversed, 0))::bigint AS reversed_minor,
    (v.receipt_reversed IS NOT NULL) AS receipt_reversed
FROM billing_receipts r
LEFT JOIN (
    SELECT receipt_id, SUM(amount_minor) AS allocated FROM billing_allocations GROUP BY receipt_id
) a ON a.receipt_id = r.id
LEFT JOIN (
    SELECT receipt_id,
        SUM(amount_minor) FILTER (WHERE kind = 'ALLOCATION') AS allocated_reversed,
        SUM(amount_minor) FILTER (WHERE kind = 'RECEIPT') AS receipt_reversed
    FROM billing_reversals GROUP BY receipt_id
) v ON v.receipt_id = r.id;

-- Monthly profit and loss uses cash actually collected, not issued invoice
-- totals. A receipt reversal reduces collected cash; a credit note changes an
-- outstanding invoice balance but is not cash collected and never appears here.
CREATE OR REPLACE VIEW billing_profit_loss AS
WITH collected AS (
    SELECT to_char(r.created_at AT TIME ZONE 'Africa/Nairobi', 'YYYY-MM') AS month,
        SUM(r.amount_minor - COALESCE(v.reversed_minor, 0))::bigint AS collected_minor,
        COUNT(*)::int AS receipt_count
    FROM billing_receipts r
    LEFT JOIN (
        SELECT receipt_id, SUM(amount_minor) AS reversed_minor
        FROM billing_reversals WHERE kind = 'RECEIPT' GROUP BY receipt_id
    ) v ON v.receipt_id = r.id
    GROUP BY 1
),
spent AS (
    SELECT to_char(e.expense_date, 'YYYY-MM') AS month,
        SUM(e.amount_minor)::bigint AS expense_minor,
        COUNT(*)::int AS expense_count
    FROM expenses e
    GROUP BY 1
)
SELECT COALESCE(c.month, s.month) AS month,
    COALESCE(c.collected_minor, 0)::bigint AS collected_minor,
    COALESCE(s.expense_minor, 0)::bigint AS expense_minor,
    (COALESCE(c.collected_minor, 0) - COALESCE(s.expense_minor, 0))::bigint AS net_minor,
    COALESCE(c.receipt_count, 0)::int AS receipt_count,
    COALESCE(s.expense_count, 0)::int AS expense_count
FROM collected c FULL OUTER JOIN spent s ON s.month = c.month;
