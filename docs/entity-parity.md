# Entity parity and immutability

This guide describes the fields and records added to reach parity with the
WebCom entity model, and the rules that keep financial history trustworthy.
It applies to every tenant schema; platform subscription settlement follows the
same append-only principle in the `platform` schema.

## 1. Records added or completed

| Area | Records | Rules |
|---|---|---|
| Customer | `address_line1`, `address_line2`, `city`, `county`, `postal_code`, `status`, `join_date` | Operational contact/profile data. Editable with an audit reason; deleting a customer with history is not allowed. |
| Plan | `plan_type`, `billing_cycle_days`, `validity_days`, `bandwidth_limit_kbps` | `plan_type` is `HOTSPOT` or `PPPOE` and cannot be changed after creation. Hotspot packages use `session_duration_mins` and optional `data_cap_bytes`; PPPoE plans use `billing_cycle_days` and no voucher duration or data cap. `/api/packages` only lists `HOTSPOT` plans. `validity_days` and `bandwidth_limit_kbps` are configuration only. Changing a plan never rewrites an issued invoice or a purchased voucher. |
| Service | `connection_type`, `ip_address`, `expire_date` | Connection details only. They do not issue invoices, apply quotas or change balances. `connection_type` is derived from `access_type`. |
| Receipt | `payment_method`, `received_by` | Permanent receipt metadata. Receipts are immutable; a wrong value is corrected by reversal plus a new receipt. |
| Invoice items | `billing_invoice_items` | Additive. Older single-description invoices stay valid. New invoices may carry up to three immutable lines whose totals equal `subtotal_minor`. |
| Expenses | `expenses` | Append-only operating costs. No edit or delete path; a correction is a new row referencing the original in its description. |
| Support | `support_tickets`, `support_ticket_messages` | Operational tickets. Messages are append-only; tickets can change state and be archived/restored with a reason and typed confirmation. |
| Traffic | `traffic_logs` | Storage-only RADIUS accounting samples. **Never rated, never charged, never quota-based**, and never able to change a balance. |
| Customer balances | `billing_customer_balances` | Derived view. No mutable running balance is stored. |
| P&L | `billing_profit_loss` | Derived monthly view from collected receipts minus reversals, and recorded expenses. |
| Platform invoices | `platform.subscription_invoices` | Append-only. Settlement writes `platform.subscription_receipts`; balances/status come from `platform.subscription_invoice_balances`. |

`db/schema.sql` and `db/platform.sql` remain the idempotent baseline. All later
changes are forward-only, checksummed migrations under `db/migrations/tenant/`
and `db/migrations/platform/`. Never edit an applied migration.

## 2. Financial semantics

- Issued invoices, receipts, allocations, reversals and credit notes are never
  edited or deleted. Database triggers reject mutation attempts.
- Reversals append compensating entries. A receipt reversal reduces **collected
  cash**; an allocation reversal frees receipt funds for manual reallocation.
- Credit notes append an immutable credit. They reduce an invoice's outstanding
  balance but are **not cash collected** and never appear in P&L collections.
- Positive adjustments are new invoices, never edits to an existing invoice.
- The platform settlement callback appends a receipt and audits it. An invoice
  row is never updated, even when fully paid.
- Reports and CSV exports read derived balance views. Export cells are
  quote-wrapped and formula-neutralised, bounded by date windows and capped at
  50,000 rows with UTF-8 BOM.

## 3. Admin workspace

New views in the admin portal:

- **Support tickets** — subscriber-linked tickets and append-only threads.
- **Customer balances** — derived outstanding totals and last ledger activity.
- **Expenses & P&L** — expense entry plus monthly collected/expense/net figures.
- **Traffic log** — read-only accounting samples with an explicit storage-only notice.

Existing views now expose the new customer, plan, service, receipt and invoice
item fields. The invoice issue form accepts up to three optional immutable line
items; when any line is completed, its calculated total replaces the manually
entered subtotal. Invoice detail shows itemised lines from
`GET /api/admin/invoices/:id/items`.

Staff navigation and actions are capability-gated. New API routes are
classified in `services/adminPermissions.js`; unmapped routes fail closed.
`ISP_ADMIN` and `SUPER_ADMIN` retain full access.

## 4. Retention

Audit logs are never deleted. The retention worker deletes only terminal,
bounded operational rows. Traffic samples use `RETENTION_TRAFFIC_LOG_DAYS`
(default 90 days) and remain subject to the bounded batch delete path; no
financial record is ever a retention target.

## 5. Verification

```bash
npm run db:migrate -- --dry-run
npm run lint
npm test

# Real Postgres ledger/immutability checks:
TEST_DATABASE_URL=postgres://... npm run test:integration
```

The integration suite creates a throwaway schema from `db/schema.sql` and
verifies: invoice item immutability, receipt metadata, receipt reversals,
credit-note balance effects, P&L derivation, append-only expenses, and that
traffic samples leave financial balances unchanged. Unit coverage includes
platform settlement append-only behaviour and additive invoice itemisation.
