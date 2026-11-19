# Administrator portal

Open **http://127.0.0.1:4000/admin/** while the project server is running. No separate frontend process or dependency installation is needed. Software owners now sign in separately at /platform/; see multi-isp.md for database-backed accounts and ISP onboarding. Use 127.0.0.1 rather than localhost on this computer: another IPv6 listener may occupy localhost:4000.

In multi-ISP mode, each admin chooses a username/password using a one-time invitation. The software owner runs `npm run setup:owner` and opens the private setup link. ISP admins receive invitation links from the owner portal. No account credentials need to be entered into source code or .env. See multi-isp.md for complete enrollment and recovery instructions. Legacy single-ISP mode alone uses environment-based credentials.

## Included workflows

- Overview shows loaded subscriber counts, active plans and payment exceptions. Bounded results are labelled; these are not global revenue or availability metrics.
- Subscribers: page through contacts and onboard a customer in one form that creates the subscriber, an active-plan service, the permanent PayBill account, the first invoice and an optional PPPoE login with automatic renewal. The plan price pre-fills the amount owed; the PayBill account is the PPPoE username. Choose whether unpaid access is restricted to the renewal portal or fully disconnected, and optionally queue activation in the same step. Router and password fields are optional; leave the router blank to configure it later. Existing contacts can still be opened to add another draft service and manage it. Edit contact details, and archive or remove a customer from the row actions or the detail view; archived customers are hidden until **Show archived** is enabled.
- Subscriber detail shows plan, amount due, paid-until date, automatic-renewal state, PPPoE username and PayBill account. Manage service provides Connect now / Disconnect now, PPPoE configuration, renewal and expiry settings, and administrative holds. Services can be edited, archived, removed and restored; an archived service is read-only for billing, PPPoE, network state and RADIUS operations.
- Service plans: list, create and edit plans with price, upload/download rate and duration. A plan used by a service or voucher is archived and made inactive; an unused plan is deleted. Archived plans can be restored from **Show archived**.
- Invoices & receipts: select a subscriber to see their services, plans, PayBill accounts, amount due and paid-until dates; issue an immutable invoice pre-filled at the plan price, record confirmed cash, associate an eligible successful unvouchered transaction, allocate partial/full payment, inspect allocation history and balances, and reverse a mis-posted allocation or receipt with an audited compensating entry.
- Payments: page through transaction outcomes.
- Reports & exports: choose an inclusive UTC date window (default: last 365 days) and review invoiced, net collected, outstanding and unallocated totals, aging buckets, receipts by method and a monthly issued/collected trend. Download invoices, receipts, payment transactions and reversals as UTF-8 CSV with a header row. Figures come from the same immutable balance views as subscriber records; reversals reduce collected totals. Exports are capped at 50,000 rows.
- Network: register routers, download a plan-aware RouterOS setup script, and inspect RADIUS accounting state; per service, configure the PPPoE login, edit its profile/password/session limit, reset a draft configuration, and queue activation or suspension. Routers with no linked services or RADIUS history can be deleted; others are archived and restorable. Configuration saves the login; activation is a separate queued worker job, so "queued" is not "connected".
- Payment settings: configure per-ISP M-Pesa Daraja, aggregator or Africa's Talking SMS credentials and enable or disable each adapter. Removing settings deletes only the saved provider configuration; payment and message history is kept.
- PayBill receipts: filter unmatched/matched, search by account or receipt, see the unmatched total, oldest age and how many exceed the review threshold, page past the newest rows, and match a reviewed receipt to its permanent billing account.
- Payment exceptions: read latest REVIEW events. Resolution remains in the existing audited API workflow.
- CPE management: inspect the CPE inventory separately from its TR-069/ACS management binding. Each assigned CPE shows its service, model, active ACS device ID and last inform. Request a refresh or reboot only while an active binding exists, and archive or remove a CPE with either a typed label, serial number or ACS device ID. A CPE with ACS action history is archived together with its binding; an unused CPE is deleted. Archived CPEs are hidden until **Show archived** is enabled.
- Record edits and removals: subscriber contacts, services, plans, routers, gateways, billing policies, PPPoE configuration, vouchers, subscriber messages and CPE inventory follow one workflow. Destructive actions require a reason and the exact record reference typed in the form. Archived records are hidden by default and can be restored where history is retained.

The billing selector loads up to 200 subscribers; invoice, receipt and allocation lists show the latest 200 records. Subscriber/payment directory pages load 50 at a time. The PayBill view pages 50 at a time with a status filter and account/receipt search. Larger billing directories and expanded history navigation are subsequent improvements. Report windows cannot exceed 3,660 days and exports are capped at 50,000 rows. Exception resolution and granular staff permissions are not exposed by this portal. Reversal is available from the receipt row and the allocation history; it appends an audited compensating entry and never edits the original row.

Creating a subscriber with a plan produces a service and permanent PayBill account. Leave the optional router and password fields blank to configure the PPPoE login later from **Manage service**. Selecting **Connect on create** queues the first router job; it is still applied by the worker, not by the form. With automatic renewal on, that first job starts in the depleted state because the first invoice is unpaid. The subscriber and service pages show the last applied access state, including "Disconnected (unpaid)", so queued and completed changes are not confused.

## Financial actions

Forms use the existing admin APIs and their validation, audit and transaction rules. Issued invoices, captured receipts and allocations are immutable. Verify details before submitting. Subtotals and allocated amounts are strings in KES minor units; rates are explicit basis points. The UI does not choose a tax rate or create fiscal invoices. Cash capture records cash already received, not an electronic collection.

Invoice and allocation forms generate one request key when opened and retain it for retries in the same form. After an uncertain network result, retry the unchanged form before starting another operation. Cash capture is identified by its unique cashbook reference. Check resulting records before abandoning a form after an uncertain result. Voucher-funded payments cannot fund invoices again. Reversal appends a compensating entry and does not refund money. See payment-allocation.md and invoicing.md for accounting constraints.

## Sessions and security

Tokens are held in memory only. Refreshing, closing the page or signing out clears the local session; no token is persisted in localStorage, sessionStorage or cookies. API 401 responses return to login. Signing out does not revoke an already issued JWT elsewhere; the existing API token lifetime still applies. Multi-ISP accounts now have Super Admin and ISP Admin roles; see multi-isp.md. Granular ISP staff permissions remain future work.

All requests go to the same origin. Record text is rendered through textContent rather than injected HTML. Admin API responses and the portal document are marked no-store by the updated server. Existing authentication and rate limits remain in force. Static files contain no credentials. Login forms support password managers and keyboard use. The layout supports mobile widths and table scrolling.

## Local verification

Browser smoke checks used a temporary server on loopback port 14002 with process-only test credentials and embedded workers disabled. These did not change the real .env credentials or create customer, invoice or receipt records. Checks covered sign-in, all seven views, opening subscriber/plan forms, sign-out and an initial mobile layout review. A narrow-screen overflow was corrected in CSS; the final visual recheck was blocked when the browser session became unavailable. Financial form submissions were not exercised in the browser against real records. Refresh clears the in-memory token by design; browser reload verification remains outstanding. Existing backend unit tests cover the financial API rules; local UI smoke checks do not prove production router or payment gateway behavior.

Restart the existing server after upgrading server.js to activate the absolute static path and cache-control changes. The public subscriber portal remains at /login.html.


ISP router and gateway setup is now available in the portal. See [ISP setup](isp-setup.md) for the current controls and operational limits. Earlier inventory-only descriptions are superseded by this setup workflow.


Permanent PayBill accounts, subscriber renewal, and opt-in PPPoE billing policies are described in [subscriber renewal](subscriber-renewal.md). Configure provider callbacks and restricted router networking before enabling them.

Each ISP configures its own Africa's Talking SMS account under **Payment settings**. The subscriber detail view lists the latest invoice and reminder messages with status, attempts and provider reference. Enabling SMS does not replay old invoices; only messages queued while the gateway is active are delivered by the notification worker. See [subscriber renewal](subscriber-renewal.md#subscriber-invoice-and-reminder-messages).

## Record edits and removals

Archive, delete, revoke, cancel and reset actions require a reason of 10-1000 characters and, except for policy reset, the exact record reference typed into the confirmation field. A record is hard-deleted only when it has no financial, job or audit history; otherwise it is archived and hidden from normal lists, with a restore action where appropriate. Invoices, receipts, allocations, reversals, payment events and audit logs are never edited or deleted. See [record management](record-management.md) for the full matrix, confirmation references, endpoint list and the database columns added by the upgrade.
