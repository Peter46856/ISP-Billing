-- Before settlement became append-only, platform.subscription_invoices stored
-- paid_minor/status directly. Carry those historical amounts into the receipt
-- ledger as a one-off append so derived balances do not mark paid tenants as
-- unpaid. The invoice rows are never edited. Fresh installations have no
-- historical invoices, so this is a no-op for them.

INSERT INTO platform.subscription_receipts
    (tenant_id, invoice_id, request_key, provider_reference, amount_minor, payment_method, received_by)
SELECT i.tenant_id, i.id,
    'legacy-backfill:' || i.id::text,
    'LEGACY-' || i.invoice_number::text,
    i.paid_minor,
    'LEGACY_IMPORT',
    'SYSTEM'
FROM platform.subscription_invoices i
WHERE i.paid_minor > 0
  AND i.status IN ('PARTIAL', 'PAID')
  AND NOT EXISTS (
    SELECT 1 FROM platform.subscription_receipts r WHERE r.invoice_id = i.id
  );
