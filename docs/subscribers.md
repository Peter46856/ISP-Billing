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
`GET /subscribers/{subscriber-uuid}` returns contact and draft service records.
Subscriber data is private admin information; no public contact endpoints exist.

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

Add service policy snapshots, NAS/device inventory, PPPoE credentials and centralized
AAA authorization/accounting. Then implement explicit service activation/suspension
with durable network commands. Billing accounts, invoices, portal login, verified
subscriber identity and RBAC remain separate work.

Tests cover HTTP authentication/validation, audit failures and association rules
using mocked PostgreSQL. Migration constraints, row locking and concurrent database
behavior still require live PostgreSQL integration tests before deployment.
