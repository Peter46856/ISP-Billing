# Reconciliation operations

All routes below are under `/api/admin` and require an admin bearer token.
The APIs operate under the existing single-admin authentication model.
Stop older processes, back up the database, and run updated app startup migrations
before using these endpoints. New tables: settlement_imports, settlement_entries,
and payment_status_checks. Payment events now also allow DISMISSED status.

## Resolve a callback exception

`POST /payment-events/{event-uuid}/resolve`

```json
{"action":"RETRY","reason":"Recovered checkout record after investigating failed database insertion"}
```

Only REVIEW events may be resolved. RETRY resets the retry budget and queues the
original immutable payload. It does not reopen terminal transactions or force a
successful payment. A later worker error may return the event to REVIEW.
DISMISS closes the event as DISMISSED, without claiming it was processed or changing
payment/service state. Reasons must contain 10–1000 characters. The audit record
captures operator, IP, reason, previous status, attempts and error. Disposition and
audit insert are one transaction: audit failure prevents disposition. Row locking
prevents stale reviewers from resolving an already queued or dismissed event.
Use `GET /payment-events?status=DISMISSED` to view closed exceptions.

## Import a normalized collection statement

`POST /settlement-imports`

```json
{
  "provider": "MPESA_DARAJA",
  "source_reference": "merchant-export-2026-11-02-batch-001",
  "entries": [
    {
      "receipt_reference": "EXAMPLE_RECEIPT",
      "checkout_reference": "EXAMPLE_CHECKOUT",
      "amount": "20.00",
      "currency": "KES"
    }
  ]
}
```

This is a normalized JSON interface, not a parser for arbitrary bank CSV/PDF files.
Convert only confirmed incoming collections from your merchant statement. Amount
means the gross customer payment before gateway fees, not the net payout. Exclude
fees, payouts and reversals; this interface does not model those accounting entries.
Provider may be MPESA_DARAJA or AIRTEL_MONEY. Currency must be KES, amount must be a
positive decimal STRING with at most two decimals, and receipts must be unique
within the batch. Checkout reference is optional; 1–500 entries are accepted,
subject to the existing 256 KB request-body limit.

The response supplies an import UUID and outcome counts. Repeating the same source
reference and normalized content returns the same import ID. Changed content with
the same source reference returns 409. Use a new source reference for a deliberate
new snapshot; imports are reconciliation observations and must never be summed as
new revenue. Matching always scopes transactions to the supplied provider.

`GET /settlement-imports/{import-uuid}/entries` returns the recorded outcomes:

- MATCHED: amount, successful local state, receipt and supplied checkout agree.
- UNMATCHED: no local transaction has the receipt or supplied checkout.
- AMBIGUOUS: supplied references point to multiple transactions.
- AMOUNT_MISMATCH: local amount differs at the cent level.
- STATUS_MISMATCH: the local payment is not SUCCESS.
- RECEIPT_MISMATCH: receipt differs or is absent locally.
- REFERENCE_MISMATCH: supplied checkout differs from the matched transaction.

Outcomes are snapshots; later payment changes do not rewrite imported evidence.
Only the first discrepancy per row is classified. The import and audit commit
atomically, without updating payment states, issuing vouchers or performing refunds.
Missing local receipts may be investigated using the original checkout reference.
This does not detect successful local payments absent from a statement, prove
statement completeness/authenticity, or reconcile fees, net payouts or bank deposits.
Those require period/coverage metadata and provider-specific statement adapters.

## Query Daraja STK status

`POST /transactions/{transaction-uuid}/mpesa-query`

This makes an on-demand upstream status inquiry for an existing Daraja checkout.
It never initiates a new customer charge. Requests are authenticated and limited to
one check per payment per 60 seconds, including failures. The request intent and
its audit commit before the network call. Evidence and completion audit commit
together afterward. If the process crashes in between, REQUESTED remains visible;
it is not evidence of a payment result. Network failures are recorded as ERROR
and return HTTP 502. Successful observations return OBSERVED and
`settlement_changed: false`, regardless of the upstream ResultCode.

`GET /transactions/{transaction-uuid}/status-checks` shows recent observations.
Only checkout reference, result code and description are retained from the upstream
response. Incomplete/mismatched responses become sanitized errors. OAuth tokens,
passkeys and signed passwords are never included in status-check evidence. Timestamps
for Daraja requests use Africa/Nairobi rather than the host operating-system zone.

The query contract follows Safaricom's STKPushQuery implementation:
https://github.com/safaricom/mpesa-php-sdk/blob/master/src/Mpesa.php

A status query is investigative evidence. This implementation does not infer missing
receipt, amount or payer details from its result. Recover a validated callback or
reconcile merchant statement evidence before implementing any audited payment repair.
No scheduled provider polling, payment repair/force-success endpoint, financial ledger
adjustments, refunds or automatic service changes are included.

## Validation limits

Unit and HTTP-contract tests mock PostgreSQL and Daraja. Test migrations, rollback,
concurrent requests and actual status-query responses against a disposable PostgreSQL
instance and Safaricom sandbox before deployment. No live money or production gateway
calls were made while implementing this release.
