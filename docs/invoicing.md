# Issued invoice foundation

Admin authentication is required for all endpoints. Apply the additive schema through normal app startup before using them. Back up PostgreSQL before upgrading.

`POST /api/admin/invoices` issues one immutable invoice for one subscriber service and a period. The subscriber is derived from the service; payer phone is never used to infer ownership.

```json
{
  "service_id": "12345678-1234-4234-8234-123456789012",
  "request_key": "LINE-0001:2026-11",
  "description": "Monthly access",
  "period_start": "2026-11-01",
  "period_end": "2026-12-01",
  "due_date": "2026-11-05",
  "subtotal_minor": "10003",
  "tax_bps": 1600
}
```

Amounts are strings in KES minor units: `10003` means KES 100.03. Tax basis points must be explicit; the example is illustrative and does not choose an applicable tax rate. The caller supplies the rate approved for its operations. Tax rounds half-up once for the invoice, using integer arithmetic. The example produces tax `1600` and total `11603`. Currency is fixed to KES. Amounts must be positive and at most 999999999999 minor units; tax accepts 0 to 10000 basis points.

Periods use ISO calendar dates, start inclusive and end exclusive. Overlapping periods for the same service are rejected, including concurrent requests. Adjacent periods are allowed. This release supports a single service charge per period. Approved downward adjustments are appended as [credit notes](credit-notes.md); a positive adjustment is issued as a new invoice.

The request key is globally unique. Retry the exact same request after a timeout: the response is 200 with `replayed: true` and the original invoice. Initial issuance returns 201. Reusing the key for changed normalized details returns 409. Concurrent retries serialize in PostgreSQL. Failed transactions do not reserve the key. Invoice numbers come from a database identity sequence, may contain gaps, and must be treated as strings by clients.

Invoice and audit writes commit together. Database triggers reject updates and deletes of issued records. Invoice amounts and periods are snapshots; later plan changes do not alter them. There is no edit, delete or void endpoint. An operator should verify details before issuing. A wrong allocation against an invoice is corrected by an audited compensating reversal; an approved reduction of the amount owed is corrected by an appended [credit note](credit-notes.md). Neither edits the invoice; see [payment allocation](payment-allocation.md).

- `GET /api/admin/invoices/{invoice-uuid}` returns one invoice, or 404.
- `GET /api/admin/subscribers/{subscriber-uuid}/invoices?limit=50&offset=0` lists invoices, newest first (maximum limit 200). An unknown subscriber returns an empty list.

This is an internal invoice record foundation. It does not transmit fiscal invoices, choose tax rules, generate PDFs or automatically collect payments. Recurring issuance and dunning-stage recording are handled by the service billing pass for services with an enabled billing policy; see [subscriber renewal](subscriber-renewal.md). Existing successful Hotspot payments remain unchanged. Audited receipts, payment allocation and partial-payment balances are now available; see [payment allocation](payment-allocation.md).

When the ISP has an active Africa's Talking SMS gateway, issuing an invoice also queues an `INVOICE_ISSUED` subscriber message in the same transaction. Queueing is idempotent and delivery happens in a separate worker; a failed SMS never rolls back or edits the invoice, receipt or access state. See [subscriber renewal](subscriber-renewal.md#subscriber-invoice-and-reminder-messages).

Validation covers input/date precision, integer rounding, retry identity, overlapping periods and HTTP authentication. The isolated PostgreSQL lab additionally exercises concurrent issuance, database immutability, audit-failure rollback and populated migration reruns. No production data or gateway is used.
