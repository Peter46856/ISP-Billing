# Subscribers and service records

This release introduces persistent subscriber identity and draft service records.
Existing anonymous Hotspot purchases continue to work without subscriber enrollment.
Subscriber phone is a contact field, not verified identity: multiple subscribers may
share it. No records are automatically merged or linked based on payer phone.

All endpoints require the existing admin bearer token and are under `/api/admin`.
Apply the additive schema through application startup before calling them. Existing
vouchers remain unlinked; the migration does not guess historical ownership.

## Create and find a subscriber

`POST /subscribers`

```json
{
  "external_reference": "CUSTOMER-0001",
  "display_name": "Example Customer",
  "phone": "0712345678",
  "email": "customer@example.com"
}
```

External reference must be unique. Phone is normalized to Kenyan international
format. Email is optional and is not verified. Duplicate references return 409.
Create operations and their audit entry commit together; audit failure rolls back.

`GET /subscribers?limit=50&offset=0` lists contacts (maximum limit 200).
`GET /subscribers/{subscriber-uuid}` returns contact records plus each service's
plan name, plan price, rate, PPPoE username, outstanding invoice balance and
paid-until date. Passwords are never returned. Subscriber data is private admin
information; no public contact endpoints exist.

## Onboard a subscriber and service in one step

Adding `plan_id` to `POST /subscribers` creates the subscriber, an active-plan
service, the permanent PayBill account, the first invoice and, optionally, the
PPPoE login and automatic renewal policy in a single transaction. Omitting
`plan_id` keeps the contact-only behaviour above.

```json
{
  "external_reference": "CUSTOMER-0001",
  "display_name": "Example Customer",
  "phone": "0712345678",
  "email": "customer@example.com",
  "plan_id": 1,
  "access_type": "PPPOE",
  "nas_id": "00000000-0000-4000-8000-000000000001",
  "password": "subscriber-chosen-secret",
  "profile_name": "Home 10M",
  "auth_mode": "LOCAL",
  "billing_enabled": true,
  "cycle_days": 30,
  "tax_bps": 1600,
  "restricted_profile": "billing-renewal",
  "restricted_rate": "128k/128k",
  "depletion_action": "RESTRICT",
  "connect_now": true,
  "network_reviewed": true
}
```

`access_type` must be `HOTSPOT` or `PPPOE`. The plan must exist and be active;
an inactive or missing plan returns 409 and rolls the subscriber back.
`service_reference` is optional and generated when blank.

For PPPoE, the generated billing account (`P` plus ten digits) is used as the
PPPoE username. There is no separate username field: the PayBill account and the
network login are the same identifier. `profile_name` defaults to the plan name
and `auth_mode` is `LOCAL` or `RADIUS` (RADIUS requires the NAS to be bound).

The plan price is the amount owed. PPPoE onboarding issues the first invoice in
the same transaction, using `price_kes × 100` as the subtotal and a period of
`cycle_days` (30 when automatic billing is off). The response includes that
`invoice`, so the subscriber never exists without a known amount due. Hotspot
services are voucher-funded and do not receive a subscription invoice.

Automatic renewal is optional and requires the PPPoE login. Set `billing_enabled`
to `true`, provide the cycle/tax/restricted settings, and confirm
`network_reviewed` only after the restricted renewal profile and its firewall
have been configured on the router. `depletion_action` is `RESTRICT` (default:
keep renewal-portal access through the restricted profile) or `DISCONNECT`
(disable the PPPoE secret completely). With it enabled, the billing worker
issues each following cycle, applies the depletion action when the invoice is
unpaid, and restores paid access after a receipt is allocated. Omitting the
block creates no policy; invoices then remain manual until the policy is saved
from **Manage service**.

Router configuration is optional at this stage. Supply both `nas_id` and
`password` to create the PPPoE secret configuration immediately; omit them to
create the service only and configure the router later through
[PPPoE provisioning](pppoe-provisioning.md). Hotspot onboarding never creates a
PPPoE configuration and ignores the network fields.

Set `connect_now` to `true` to queue the first router job in the same
transaction; it requires the PPPoE login. Without automatic renewal the job is
`ENABLE` and targets `PAID`. With automatic renewal the first invoice is already
due, so the job starts in the depleted state (`RESTRICT`/`RESTRICTED` or
`DISABLE`/`DISCONNECTED` for the `DISCONNECT` policy) instead of briefly granting
unpaid access.

The response returns `subscriber`, the new `service` (including `billing_account`),
`network` when a PPPoE login was created, `invoice` when one was issued, the
saved `billing` settings, and `job` when activation was queued. Audit entries for
`CREATE_SUBSCRIBER`, `CREATE_SERVICE`, `CONFIGURE_PPPOE`,
`SET_SERVICE_BILLING_POLICY`, `QUEUE_SERVICE_NETWORK` and `ISSUE_INVOICE` commit
with the same transaction. Creating the subscriber does not contact the router:
network changes are queued as service jobs and applied by the worker.

## Record a service

`POST /subscribers/{subscriber-uuid}/services`

```json
{
  "service_reference": "LINE-0001",
  "access_type": "HOTSPOT",
  "plan_id": 1
}
```

The referenced subscriber and active plan must exist. Service reference is globally
unique; one subscriber may have many services. HOTSPOT and PPPOE access types are
accepted. New services begin as DRAFT. Client-supplied status values are ignored.
For subsequent PPPoE configuration and activation, see pppoe-provisioning.md.
RADIUS policies and accounting remain future work.

## Associate an existing Hotspot voucher

`POST /services/{service-uuid}/vouchers`

```json
{
  "voucher_id": "00000000-0000-4000-8000-000000000001",
  "reason": "Confirmed subscriber ownership through the customer support process"
}
```

An operator must establish ownership before linking; matching phone numbers do not
prove ownership. This operation accepts only HOTSPOT services and vouchers whose
payment is SUCCESS and plan matches the service. Missing, mismatched, already-linked,
or unpaid vouchers are rejected. Voucher locking prevents concurrent reassignment.
Linking is audited atomically and does not change credentials, validity, router state,
or payment state. A service can retain multiple purchased vouchers over time.
The link identifies the access beneficiary, not necessarily the person who paid.
There is no reassignment or unlink endpoint in this release.

`GET /services/{service-uuid}/vouchers` returns the newest 100 linked vouchers with
transaction IDs, expiry and observed local provisioning flags. Passwords are excluded.
Hotspot services stay DRAFT even if a separately purchased linked voucher is active;
the new service provisioning lifecycle applies only to PPPoE.

## Next integration work

PPPoE credentials, NAS inventory and opt-in billing policies now exist. See
[PPPoE provisioning](pppoe-provisioning.md), [subscriber renewal](subscriber-renewal.md)
and [reconciliation](reconciliation.md). Remaining work is centralized AAA
accounting, verified subscriber identity, granular staff permissions and router
setup artifact generation.

Tests cover HTTP authentication/validation, audit failures and association rules
using mocked PostgreSQL. Migration constraints, row locking and concurrent database
behavior still require live PostgreSQL integration tests before deployment.
