# Subscriber payments and renewal

## ISP workflow

Each subscriber service receives a permanent billing account, such as `P0000000001`. Older longer account numbers continue working unchanged. Existing services are backfilled during migration. It is shown on the subscriber detail page and in **Subscribers → Open → Manage service**, and it is also the PPPoE username when onboarding creates the login. Never use payer phone number as account ownership proof.

Creating a subscriber with a plan in the admin portal issues the first invoice from the plan price immediately. Without automatic renewal, that invoice stays manual until a receipt is allocated. With automatic renewal enabled on the same form, the reconciliation worker also depletes unpaid access and restores it after payment. A PPPoE login can optionally be queued for connection in the same step; when automatic renewal is also on, the service starts in its depleted state because the first invoice is still unpaid.

Subscriber portal: `/renew/?isp=<ISP slug>`. The subscriber signs in with their billing account and PPPoE password. The portal shows the plan, invoices, outstanding amounts, last applied access mode and this ISP PayBill shortcode. It sends an STK request for the total outstanding invoice balance; whole-KES STK limitations are checked rather than silently rounding. The request is permanently tied to the signed-in service. Hotspot purchases remain at `/login.html?isp=<slug>` and issue vouchers rather than PPPoE receipts.

## Daraja setup

Configure the ISP's own M-Pesa credentials under **Payment settings**. Provision an actual Daraja-enabled PayBill; entering a shortcode alone does not activate the merchant account. Register the following publicly reachable HTTPS callbacks with Safaricom for that shortcode:

- Confirmation: `/webhooks/<slug>/mpesa/c2b/confirmation`
- Validation: `/webhooks/<slug>/mpesa/c2b/validation`

The existing STK callback remains `/webhooks/<slug>/mpesa`.

Server setting `MPESA_C2B_TRUSTED_IPS` is a comma-separated list of exact provider source IPs, obtained from Safaricom for the deployed environment. No guessed addresses or prefix matching are accepted. Configure the same allowlist at the reverse proxy/firewall, strip untrusted forwarding headers, and block direct access to the application. An empty or malformed list rejects C2B requests. Correct source verification is required before live use; these callbacks do not carry an application-verified cryptographic signature. Registration is an operator action in Daraja, not performed merely by saving billing settings.

Confirmation checks the shortcode, exact amount and permanent account. Matched payments create immutable service receipts. Unmatched references appear in **PayBill receipts** for audited manual matching. That view filters by unmatched/matched, searches by account or receipt fragment, shows the unmatched amount and oldest age, and pages past the newest 50 rows so an older exception cannot disappear. Duplicate/conflicting confirmations cannot create additional credit. A shared receipt claim prevents the same M-Pesa receipt from funding both STK and C2B. Observations already owned by another channel require reconciliation and cannot be manually credited again. Retain provider statements and reconcile missed or rejected callbacks; delivery is not assumed guaranteed. `/health/attention` counts unmatched confirmations older than `PAYBILL_REVIEW_STALE_MINUTES` (default 60) so unreviewed money raises the same alert as a failed queue.

No payment reversals are automatically processed. A provider reversal needs a separately audited correction workflow before financial access can be reversed.

## Automatic PPPoE billing

Under **Manage service → Renewal & expiry settings**, set cycle days, approved tax basis points, restricted profile/rate, depletion action and explicit network-review confirmation. The same policy can be enabled during one-screen onboarding when the router login is configured. Automation is disabled for existing services until configured. The reconciliation worker issues a prepaid calendar-period invoice if no current/future invoice exists, applies service-bound PayBill/STK receipt funds oldest-first, and queues access based on fully paid current invoices. Period boundaries use Africa/Nairobi dates. This is calendar-period billing: late payment covers the displayed period, not a fresh full-duration prepaid interval. Partial payments remain credited but do not grant paid access. Overpayments remain available for future invoices. An inactive plan is not silently replaced.

`depletion_action` controls what happens when no current invoice is fully paid:

- `RESTRICT` (default) switches the owned PPP secret to the separate restricted renewal profile. The subscriber keeps renewal-portal access, so this is the recommended option.
- `DISCONNECT` disables the owned PPP secret and drops active sessions. It removes access to the renewal portal too, so the customer needs another way to pay or contact the ISP.

An operator or administrative hold always wins over payment state. A paid service stays held until the hold is cleared.

Manual cash or other receipts use the existing reviewed receipt/allocation workflow. Once a current invoice is fully allocated, the same access rules apply. Confirmed PayBill/STK payments and reviewed invoice allocations also apply funds and queue the access change immediately after the money is committed, instead of waiting for the next pass. That immediate step is best-effort: if it fails, the receipt stays committed and the reconciliation worker retries on its normal cadence. The router change itself remains asynchronous. A manual suspension is a separate hold; paying an invoice never clears it. Draft/suspended services start with that hold when billing automation is first configured. Activation clears the hold but an unpaid account still receives the configured depletion action. Failed router commands remain visible for operator review. Disabling automation is refused while the service is restricted or disconnected, because that would leave the login in a depleted state; restore paid access or set a manual hold first.

Workers must run; local startup disables embedded workers. `npm run worker:reconcile` processes subscription billing and PPPoE network jobs, while the payment worker confirms pending STK observations. Hotspot provisioning and expiry also require their existing workers.

## Subscriber invoice and reminder messages

Each ISP can connect its own Africa's Talking account under **Payment settings -> Africa's Talking SMS**. Enter the username, API key, optional registered sender ID and sandbox/production environment. The API key is encrypted at rest; saving an edit with a blank secret preserves the stored one. Enabling the gateway only allows future messages to be queued and submitted. It never sends a backlog of invoices that were issued while SMS was off.

Messages are written to the tenant `subscriber_notifications` outbox:

- `INVOICE_ISSUED` when an invoice is issued. It needs an active SMS gateway and a subscriber phone number at that moment.
- `DUE_SOON` while an open invoice is due within the next three days and is not yet past due.
- `OVERDUE` once an open invoice is past its due date.

Reminders are sent only for invoices issued before today, so the invoice message always comes first. `GRACE` never produces an SMS. Invoice and notice request keys make queueing idempotent: a retried billing pass cannot queue the same message twice. Message content is limited to the invoice number, plan, amount, due date, PayBill shortcode and permanent account; it never includes router credentials or internal notes.

Delivery is a separate worker pass. Run `npm run worker:subscriber-notifications`, or use the `hotspot-billing-subscriber-notification-worker` systemd unit. The worker claims one queued row at a time with `FOR UPDATE SKIP LOCKED`, submits it to Africa's Talking and records `SENT` with the provider message ID. A rejected or uncertain submission becomes `FAILED` with a generic reason; the recipient and message body are never written to logs. `PROCESSING` rows left by a crash stay visible for operator review. "Sent" means the provider accepted the message, not that the handset received it. Delivery failures never change an invoice, receipt or access decision.

Operators can see the latest 200 messages, status, attempts and provider references under **Subscribers -> Open**. The same history is available from `GET /api/admin/subscribers/{subscriber-uuid}/notifications?limit=50&offset=0`. The retention worker removes only terminal (`SENT`/`FAILED`) rows older than the configured notification window; queued messages are never discarded by retention.

## Restricted renewal network

`RESTRICT` uses this renewal path. `DISCONNECT` does not and requires no restricted profile. Create a **separate** RouterOS PPP profile with the configured rate, `only-one=yes` and `address-list=billing-renewal`. Use a dedicated, non-overlapping restricted address pool. Configure and review firewall rules for that list before enabling automation:

- Permit only the necessary DNS resolver and the public billing portal HTTPS destination(s).
- Deny other forwarding and access to router management/internal networks; place enforcement before FastTrack or broad allow rules.
- Block ungoverned IPv6 access or implement equivalent IPv6 restrictions. IPv4-only rules do not restrict IPv6.
- Keep both the subscriber renewal portal and Hotspot purchase portal available from the restricted network; all page assets are served locally.

The billing worker checks profile name, rate, only-one and the address-list marker, but cannot prove the complete firewall/path is correct. It changes the owned local PPP secret, or checks the RADIUS profile, disconnects matching sessions and lets the CPE reauthenticate. RADIUS independently evaluates paid entitlement at login and returns the restricted group for unpaid services. For RADIUS-authenticated services, `DISCONNECT` also depends on the RADIUS bridge rejecting depleted logins; deleting the current session alone does not prevent reauthentication. Existing active sessions change only when network commands succeed.

This is renewal access, not guaranteed automatic browser redirection. PPPoE clients behind a CPE do not reliably expose captive-portal detection, and HTTPS must not be intercepted. Provide the renewal URL to customers and use an explicitly configured HTTP landing page/notifications where appropriate. No automatic router firewall changes are made by these forms.

## Hotspot limits

Purchased duration and byte caps are snapshotted on new vouchers. RouterOS receives `limit-uptime` and `limit-bytes-total`; zero bytes means unlimited data. Editing a plan does not expand a purchased voucher on retry. RouterOS enforces the quota, and expiry cleanup removes timed-out credentials. The RouterOS Hotspot/walled garden must be deployed so unauthenticated/exhausted clients can reach the purchase portal. A new verified payment creates a fresh voucher, not an extension of an exhausted voucher. Existing legacy vouchers retain their original expiry and legacy duration fallback; no new historical byte cap is invented.

## Verification limits

Disposable PostgreSQL/FreeRADIUS tests cover financial replay, concurrency, rollback, tenant isolation and authorization. Router REST tests use mocks. Live Safaricom payments, deployed firewall behavior, physical MikroTik/CPE reconnection and automatic browser detection require deployment testing. No lab router was available.

References: [Safaricom C2B](https://developer.safaricom.co.ke/apis/CustomerToBusiness), [MikroTik HotSpot](https://help.mikrotik.com/docs/spaces/ROS/pages/56459266/HotSpot+-+Captive+portal).


## Payment-only captive renewal

The primary `/renew/` screen automatically identifies a subscriber from their current PPPoE connection, then displays the assigned package/current invoice balance and asks only for payment method and phone number. Airtel appears only when that ISP enables the existing aggregator adapter; a compatible Airtel provider still needs to be deployed and tested.

Recommended deployment: a private VPN between each ISP NAS and the billing network, with PPPoE client source IPs preserved. Use a dedicated trusted path to the application that preserves the TCP source. The automatic detector deliberately ignores `X-Forwarded-For`, URL IPs/MACs/router IDs and browser-submitted service IDs. A shared public NAT address or ordinary reverse proxy cannot identify a subscriber this way. Do not expose unencrypted PPPoE credentials or private billing traffic; terminate HTTPS on a path that preserves source IP or deploy source-preserving layer-4 forwarding. VPN routing, certificates and NAS anti-spoofing/source validation require deployment configuration.

In **Super Admin → ISP tenants → Routed renewal network**, assign each ISP a unique private routed PPPoE range after verifying source preservation. Overlapping ISP ranges are rejected. Deploy RADIUS accounting with a framed IP and timely interim updates. The detector requires exactly one open session updated within ten minutes on an enabled NAS, then verifies the same address and username against the router’s live PPP active-session list over trusted HTTPS. Router failure or disagreement prevents automatic identification; stale accounting and IP reuse must not redirect a payment to another service. Local-secret-only PPPoE deployments need migration to the RADIUS accounting path for automatic identification; account sign-in remains an explicit fallback for off-network customers.

Connection checkout tokens last five minutes, reveal no private account/history, and are revalidated against the same source IP and RADIUS session at checkout. Reconnect or refresh the connection check if the token expires. The requested amount and invoice come from the server, not from the browser. Payment is bound to the current package invoice, rather than the sum of historical arrears. Any surplus remaining on a targeted receipt stays credited for audited review/allocation instead of being silently diverted to older invoices. Manual account sign-in retains the full-account billing workflow.

The deployment has not been configured with a live VPN/NAS session by this code change. Opening the portal on localhost correctly reports that the connection is unidentified; it does not invent a subscriber identity.
