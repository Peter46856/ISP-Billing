# Credit notes and adjustments

Issued invoices, receipts and allocations are immutable by database trigger. An approved reduction of an invoice is therefore **not** an edit: it is an appended, immutable `billing_credit_notes` row that the invoice balance view subtracts from the outstanding amount. Positive adjustments are issued as a new invoice; there is no debit-note edit of an existing invoice.

`POST /api/admin/invoices/{invoice-uuid}/credit-notes` is not the route; use:

```http
POST /api/admin/credit-notes
```

```json
{
  "invoice_id": "12345678-1234-4234-8234-123456789014",
  "request_key": "credit-note-2026-0001",
  "category": "GOODWILL",
  "amount_minor": "2500",
  "reason": "Approved goodwill credit after a confirmed service outage"
}
```

- `category` is one of `GOODWILL`, `DISCOUNT`, `CORRECTION` or `WRITE_OFF`.
- `amount_minor` is a positive whole-number string in KES minor units (`2500` = KES 25.00), capped at 999999999999. It cannot exceed the invoice's current outstanding balance.
- `reason` is mandatory, trimmed to 10–1000 characters and written to the audit row.
- `request_key` is unique among credit notes and restricted to 1–100 letters, digits, `.`, `_`, `:`, or `-`. An exact retry returns HTTP 200 with `replayed: true`; reuse with different details returns 409. The normalized details are hashed so retries cannot silently change an approved credit.

The invoice, subscriber and service are derived from the invoice ID, never from the reason text. The service is locked with the invoice while balances are rechecked, so concurrent credits and allocations cannot both spend the same outstanding amount. The credit row and its `ISSUE_CREDIT_NOTE` admin audit entry commit together. Service access is re-evaluated after commit; a failed re-evaluation is logged and left to the billing worker rather than rolling back the financial record.

Credit notes are financial corrections, not refunds. They do not move money, contact a payer or change a gateway transaction. Confirm the physical refund, discount approval or write-off through your own process and record the approval reference in the reason.

The invoice balance view now includes `credited_minor`. `outstanding_minor` and `payment_status` include credits; `paid_minor` and report `collected_minor` do not, so credits are never reported as cash collected. Credit notes appear in the credit-notes CSV export and in the invoice export's `Credited (KES)` column.

- `GET /api/admin/invoices/{invoice-uuid}/credit-notes?limit=50&offset=0` lists notes for one invoice, newest first.
- `GET /api/admin/subscribers/{subscriber-uuid}/credit-notes?limit=50&offset=0` lists notes for one subscriber.
- Both lists accept `limit` 1–200 and `offset` 0–1000000.

Database triggers reject updates and deletes of credit notes. There is no edit, delete or void endpoint. Applying `db/migrations/tenant/0001_credit_notes.sql` adds the table and upgrades the balance view on an existing installation; `db/schema.sql` contains the same definition for new installs.
