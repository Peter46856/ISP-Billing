# Two-level billing and device management

Requested 2026-11-04. This document records the implemented platform billing boundary and the remaining ACS work.

## Relationships

Software owner -> ISP subscription -> ISP subscriber services (Hotspot and PPPoE).
Platform subscriptions and ISP subscriber billing have separate invoices, receipts, payment ownership and credentials. A subscriber payment must never settle an ISP platform invoice automatically.

## Implemented platform billing

- Super Admin can create editable software packages with a monthly base fee, per-active-Hotspot-client fee, per-active-PPPoE-client fee and a 0-90 day grace period.
- Assigning a package creates the ISP's first immutable monthly invoice. The dedicated `npm run worker:platform` worker rolls later monthly periods and invoices them without contacting a router.
- Invoice usage is a transparent snapshot at invoice issuance: unique active, unexpired Hotspot vouchers and active PPPoE services. An issued invoice preserves its package rates and counts.
- Each ISP sees only its own software subscription and outstanding platform invoices. The platform owner sees every ISP's package, invoice and access state.
- After the grace date for an unpaid invoice, the ISP administrator API is read-only except for its platform payment action and password change. Subscriber sessions and tenant background work are not suspended.
- The owner configures a dedicated platform Daraja account under **M-Pesa collection**. An ISP can trigger an STK push only for its exact server-calculated outstanding invoice; the Daraja callback, not the browser, marks it paid.

## Remaining gaps

- Platform PayBill/C2B collection, partial-payment receipt allocation, tax, credit notes and dunning notices are not yet implemented. The current platform collection flow is Daraja STK for the exact outstanding amount.
- ISP billing already has subscriber invoices, receipts and allocation records. Recurring scheduling, dunning and subscription entitlements require extension.
- PPPoE has queued activation/suspension and job outcomes. Hotspot has voucher expiry cleanup. Neither is a complete two-level billing enforcement policy.
- Platform tenant suspension currently blocks application access and worker passes. It does not guarantee router disconnection. Reusing that flag for nonpayment would also prevent ordinary tenant workers from performing cleanup.
- TR-069/ACS integration covers connection setup, verified CPE inventory, tenant-scoped refresh/reboot actions and audited archive-or-delete removal. Wi-Fi/WAN credential changes, firmware management, factory reset and automated provisioning presets remain unimplemented.

## Implementation design

1. Platform packages: editable names, prices, currency, cycle, separate Hotspot/PPPoE allowances and grace policy. Save purchased terms as immutable subscription/invoice snapshots. Changes to a package must not silently rewrite issued invoices.
2. Platform subscription ledger: package assignment, cycle anchor, next invoice date, invoices, receipts, allocations and audit history. Use exact minor-unit amounts and idempotent generation and payment settlement. The owner configures platform payment credentials separately from ISP payment credentials.
3. Portal workflows: owner manages packages, ISP subscriptions and receivables; ISP sees its own software package, usage, renewal date, invoices and payments alongside its subscriber billing section. Billing access remains available during payment restriction.
4. Subscriber cycles: recurring invoices and configurable grace periods for billed service subscriptions. Respect voucher duration for Hotspot; do not apply a recurring invoice model to every voucher implicitly.
5. Enforcement: independent suspension reasons for subscriber arrears, ISP subscription arrears, manual operator action and administrative disablement. Restoring one reason must not override another. Persist commands and outcomes; retries must be idempotent. A queued command is not a confirmed disconnection. Cross-tenant owner actions require explicit target scope, reason and owner/tenant audit records.
6. ACS integration: a separate ACS service handles TR-069 sessions and device management. Billing maps each CPE to one tenant and subscriber service. The billing backend mediates ACS requests; tenant users must not receive shared ACS credentials or query arbitrary devices. Device commands require authorization and audit. Router subscriber access enforcement remains separate from CPE reboot/reset/management.

## Confirmed policies

- Editable monthly base fee plus separate Hotspot and PPPoE active-client rates.
- Track registered Hotspot accounts, unexpired vouchers and concurrent sessions; charge for unexpired vouchers, not their sum. Use a defined usage measure across the billing month rather than a single invoice-day snapshot.
- ISP nonpayment after grace makes ISP administration read-only, with an exception for paying its software invoice. Existing subscribers stay connected. Network/payment/accounting/expiry workers must continue independently of administrative write restrictions.
- Super Admin sees each ISP's connected subscriber records but does not directly disconnect individual subscribers.
- Integrate self-hosted GenieACS with tenant-scoped device access.

## Subscriber renewal implementation

Permanent service billing accounts, separate C2B receipts, subscriber PPPoE renewal portal and opt-in invoice-based restricted access are now implemented. See [subscriber renewal](subscriber-renewal.md). Platform-to-ISP subscription billing is now implemented separately; ACS service integration remains outstanding.

Do not enable new charging, automatic disconnection, default prices or grace periods until these policies are confirmed. Hardware/CPE verification needs suitable devices; no lab MikroTik router is available.
