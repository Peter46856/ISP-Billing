# Invoice receipts and partial payments

Apply the additive schema using normal app startup before using these admin-only APIs. Back up the database before upgrading. No existing payment, voucher, subscriber or invoice is automatically linked or changed.

## Record confirmed cash

`POST /api/admin/billing-receipts`

```json
{
  "subscriber_id": "12345678-1234-4234-8234-123456789012",
  "source": "CASH_MANUAL",
  "external_reference": "CASHBOOK-2026-0001",
  "amount_minor": "10000",
  "reason": "Cash counted and recorded in cashbook"
}
```

This records an operator's confirmation of cash received; it does not request or verify an electronic payment. Use the actual unique cashbook reference and establish the subscriber association through your support/payment process. Phone matching is not proof of ownership. Amounts are positive KES minor-unit strings, at most 999999999999. For example, `10000` means KES 100.00.

## Associate a successful transaction

Use the same endpoint with `source: "TRANSACTION"`, `transaction_id`, and `external_reference` equal to the transaction's stable checkout/reference_id. Omit `amount_minor`: it is derived exactly from the stored transaction amount. Supply `subscriber_id` and a reason documenting the ownership check.

Only SUCCESS transactions with no associated Hotspot voucher qualify. Existing normal Hotspot checkouts issue a voucher and are deliberately ineligible: that money already paid for access. No new electronic invoice checkout is introduced by this release. A future dedicated invoice payment flow must avoid voucher issuance. A transaction may back only one receipt. This association relies on the existing transaction status; it performs no live provider query.

Source and external_reference jointly identify a receipt globally. Exact retries return 200 with `replayed: true`; first capture returns 201. Changed details with the same reference return 409. Reasons are trimmed and must contain 10-1000 characters. Both receipt capture and its audit record commit together.

## Allocate part or all of a receipt

`POST /api/admin/invoices/{invoice-uuid}/allocations`

```json
{
  "receipt_id": "12345678-1234-4234-8234-123456789013",
  "request_key": "allocation-2026-0001",
  "amount_minor": "5000",
  "reason": "Customer confirmed payment for this invoice"
}
```

The URL selects the invoice. The receipt and invoice must belong to the same subscriber. An allocation cannot exceed either the receipt's remaining funds or the invoice's remaining balance. A receipt can pay multiple invoices for that subscriber; multiple receipts can pay one invoice. Unused receipt funds remain unallocated, available for later allocation. Overpayments are never silently discarded or forced onto an invoice.

The globally unique request_key makes retries safe. Exact retries return the original allocation with 200 and `replayed: true`; changed details return 409. Initial allocation returns 201. Row locks serialize changes to the receipt and invoice; current balances are read after those locks. Allocation and audit commit together. Retrying a committed allocation does not append another audit or allocation row.

## Read balances and history

- `GET /api/admin/invoices/{invoice-uuid}` and the subscriber invoice list now include `paid_minor`, `outstanding_minor`, and `payment_status` (`UNPAID`, `PARTIAL`, `PAID`). All amounts remain strings.
- `GET /api/admin/subscribers/{subscriber-uuid}/receipts` returns receipt details, `allocated_minor` and `unallocated_minor`.
- `GET /api/admin/invoices/{invoice-uuid}/allocations` returns allocation history.

Both history lists support `limit=50&offset=0`, maximum limit 200. Unknown parent IDs return empty lists. Invoice and receipt balances are computed from committed append-only records in a single SQL statement, rather than mutable cached totals. Issuance/replay responses remain the original invoice snapshot; use GET for current balances.

Database triggers reject updates/deletes of receipts and allocations. Allocation creation must use the application transaction and locking protocol; direct database writers can bypass business checks and must not insert ledger rows.

## Reverse an allocation or receipt

Receipts and allocations stay immutable. A correction appends a compensating `billing_reversals` entry that the balance views subtract, so history keeps both the mistake and its correction.

`POST /api/admin/allocations/{allocation-uuid}/reverse`

```json
{"request_key": "reversal-2026-0001", "reason": "Allocated to the wrong invoice"}
```

`POST /api/admin/billing-receipts/{receipt-uuid}/reverse`

```json
{"request_key": "reversal-2026-0002", "reason": "Duplicate cash receipt entry"}
```

Reversing an allocation posts its full amount back to the receipt and re-opens the invoice. Because freed money would otherwise be spent again by the automatic pass, the receipt is placed on an automatic-allocation hold; the next manual allocation from that receipt clears the hold. A receipt reversal requires every allocation from it to be reversed first and offsets the receipt for its full recorded amount. Both actions lock the receipt and invoice in the same order as allocation, require a globally unique `request_key` and a 10-1000 character reason, write an admin audit row, and re-evaluate service access when an invoice is no longer paid. Exact retries return 200 with `replayed: true`; changed details or a second reversal return 409.

Reversal is a financial correction, not a refund. It does not move money, contact the payer or reopen a payment gateway collection. Confirm the physical refund or cash adjustment through your own process and record it separately. Approved discounts, goodwill credits and write-offs use [credit notes](credit-notes.md), which are also append-only and never edit an invoice, receipt or allocation.

This layer only records money. Subscriber-initiated STK and PayBill payments can additionally settle invoices and drive access automatically through an enabled service billing policy; see [subscriber renewal](subscriber-renewal.md). Recording a receipt or allocation on its own does not initiate a gateway collection.

## Validation

Unit tests cover input precision, ownership, limits, retries, voucher double-spending, unsuccessful transaction rejection, audit errors, reversal idempotency, allocation-before-receipt ordering and HTTP authentication. The isolated PostgreSQL lab exercises concurrent invoice/receipt limits, exact transaction conversion, partial-to-paid transitions, audit rollback, immutability and populated migrations. FreeRADIUS regression checks run alongside them. No live cash transaction, payment gateway or router is used.
