# Editing and removing records

Administrators can correct operational and configuration records without weakening the financial ledger. Invoices, receipts, allocations, reversals, payment events and audit entries remain immutable: they are never edited or hard-deleted through these controls. A mis-posted payment is corrected with an audited compensating reversal, as described in [payment allocation](payment-allocation.md).

The controls are available in the admin portal and through the admin API. Apply the additive schema by starting the updated app before using them. Existing records keep working; `archived_at` starts as `NULL`.

## Scope

| Record | Edit | Remove | Restore |
| --- | --- | --- | --- |
| Subscriber contact | `PATCH /api/admin/subscribers/:id` | `DELETE /api/admin/subscribers/:id` | `POST /api/admin/subscribers/:id/restore` |
| Subscriber service | `PATCH /api/admin/services/:id` | `DELETE /api/admin/services/:id` | `POST /api/admin/services/:id/restore` |
| Service plan | `PATCH /api/admin/plans/:id` | `DELETE /api/admin/plans/:id` | `POST /api/admin/plans/:id/restore` |
| Router | `PATCH /api/admin/routers/:id` | `DELETE /api/admin/routers/:id` | `POST /api/admin/routers/:id/restore` |
| Gateway settings | `PUT /api/admin/gateways/:providerName` | `DELETE /api/admin/gateways/:providerName` | configure again |
| Billing policy | `PUT /api/admin/services/:id/billing-policy` | `DELETE /api/admin/services/:id/billing-policy` | `PUT` the policy again |
| PPPoE configuration | `PATCH /api/admin/services/:id/network` | `DELETE /api/admin/services/:id/network` | configure again |
| Voucher | no edit after issue | `POST /api/admin/vouchers/:id/revoke` | not available |
| Subscriber message | no edit | `POST /api/admin/notifications/:id/cancel`, `DELETE /api/admin/notifications/:id` | not available |
| CPE inventory and ACS binding | no edit | `DELETE /api/admin/cpe/:id` | map the CPE again |

Archived records are hidden from normal lists. Every affected list accepts `include_archived=true`, and the portal shows **Show archived** / **Hide archived**. The subscriber directory, service plan list, router list and CPE list use this filter. Subscriber detail always includes archived services so history stays reachable.

## Destructive-action requirements

Every removal, archive, revoke, cancel or reset requires:

1. **A reason** of 10-1000 characters. The trimmed value is stored in `admin_audit_log.details_json`.
2. **A typed confirmation** of the record's human-readable reference, matched exactly after trimming. The reference differs per record type (see the table below).

Both checks run on the server. The portal applies the same rules before submitting so an accidental click cannot reach the API. If either check fails, nothing is changed.

| Action | Type to confirm |
| --- | --- |
| Remove subscriber | Customer reference or full name |
| Remove service | Service reference or permanent `billing_account` |
| Remove plan | Plan name |
| Remove router | Router name |
| Remove gateway settings | Provider name, for example `MPESA_DARAJA` |
| Reset billing policy | Reason only |
| Reset PPPoE configuration | Service reference or PPPoE username |
| Revoke voucher | Voucher username |
| Cancel or delete message | Recipient phone number |
| Remove CPE | CPE label, serial number or ACS device ID |

The reason and confirmation are validated inside the same database transaction as the change and its audit entry. A failed validation leaves the record untouched.

## Archive versus hard delete

Removal is deliberately conservative. A record is hard-deleted only when it has no history that needs to survive. Otherwise it is archived, which hides it from normal operations while preserving every linked financial, job and audit row.

### Subscribers

- All services must be archived before a subscriber can be archived. Active services block the operation.
- A subscriber with no services, no receipts and no message history is hard-deleted.
- Any service, receipt or notification history causes an archive instead.
- Archived subscribers cannot be edited, cannot receive new services, and cannot have services restored until the subscriber is restored.
- Restore requires a reason.

### Services

- A service with a pending router job cannot be removed; wait for the job to finish.
- Hard delete requires `status = 'DRAFT'` and no invoices, dunning notices, notifications, network jobs, vouchers, transactions, RADIUS history (accounting events, sessions, login reservations, fraud alerts, NAS events) or assigned CPE inventory. The delete also removes its draft billing policy and PPPoE configuration.
- Otherwise the service is archived and its billing policy is disabled. Invoices, receipts and access history remain.
- A service whose applied billing mode is `RESTRICTED` or `DISCONNECTED` must first return to paid access or be manually suspended, so an archive cannot strand credentials in a depleted profile.
- Archived services are read-only: billing, holds, PPPoE edits/reset, network-state changes, RADIUS policy changes and RADIUS authentication all refuse them.
- Restore requires the subscriber to be active first.

### Plans

- A plan referenced by any service or transaction is archived and made inactive. Issued invoices and already purchased vouchers keep the amounts and terms captured when they were created.
- An unused plan is hard-deleted.
- Archived plans are excluded from onboarding and service-plan selection. Editing an archived plan is refused until it is restored.
- Restore clears `archived_at` and sets `is_active = true`.

### Routers

- A router linked to any `service_network_configs` row cannot be removed.
- The current default Hotspot router (`MIKROTIK_ROUTER` gateway `nas_id`) cannot be removed; select another router first.
- A router with RADIUS accounting events, sessions, login reservations or NAS events is archived.
- An unused router is hard-deleted.
- Archived routers are omitted from router lists and from normal provisioning selection.

### Gateways

Gateway settings are a physical configuration row. Deleting them removes the saved provider credentials and configuration for that ISP. Invoices, receipts, payment events and subscriber messages are separate records and are kept. The provider can be configured again later.

### Billing policies

A billing policy can be reset only when automatic billing is disabled, the applied mode is not `RESTRICTED` or `DISCONNECTED`, no manual or administrative hold is set, and no router job is pending. The reset deletes only `service_billing_policies`; invoices, receipts and allocations are untouched.

### PPPoE configuration

The PPPoE profile, password and session limit can be edited while the service is not archived and no router job is pending. Leave the password blank to keep the stored value. The username is permanent because it is also the PayBill account.

Reset is narrower than archive: it requires a `DRAFT` service, automatic billing disabled and no pending job. It deletes only `service_network_configs`. The billing policy, invoices and receipts remain; use the billing-policy reset separately if that is also intended.

### Vouchers

Vouchers are never hard-deleted through the portal. Revocation disables the voucher, records `revoked_at` and `revoke_reason`, and keeps payment and usage history. If the voucher was provisioned on a router, a `DELETE` entry is queued in `provisioning_queue` unless one is already pending or processing. The worker removes it from the router.

### Subscriber messages

- Only a `QUEUED` message can be cancelled. A message already with the SMS worker (`PROCESSING`) must finish first.
- Cancelling sets `CANCELLED`, `cancelled_at` and `cancel_reason`; the row is kept.
- Only terminal messages (`SENT`, `FAILED`, `CANCELLED`) can be hard-deleted.
- Deleting a message does not delete its invoice, receipt or access history.

### CPE inventory and ACS bindings

CPE inventory (`platform.cpe_devices`) is separate from the TR-069/ACS management binding (`platform.acs_devices.cpe_id`). The platform owner maps a verified GenieACS device to one ISP PPPoE service; this creates both the inventory row and its binding. Re-mapping after removal creates a fresh inventory row.

A CPE with `platform.acs_actions` history is archived together with its active ACS binding. Otherwise the binding and inventory row are deleted. Active-only partial unique indexes allow the same ACS device, service or CPE to be mapped again after removal. Archived CPEs are hidden by default and cannot receive refresh/reboot actions. A CPE can remain in inventory without an active binding, but actions require one.

## Financial records are never removed here

The following tables are not exposed through record management and have no archive/delete endpoints:

`billing_invoices`, `billing_receipts`, `billing_receipt_allocations`, `billing_reversals`, `billing_receipt_auto_holds`, `billing_invoice_balances`, `billing_dunning_notices`, `payment_events`, `transactions`, `admin_audit_log` and their tenant/platform equivalents.

Their immutability triggers remain in force. The removal checks count these rows precisely so that a record with financial history is archived instead of deleted. A void or reversal is always a new audited row.

## Audit trail

Each change writes an `admin_audit_log` row in the same transaction, with the actor, IP address, action, resource type and ID, and details. Typical actions:

`UPDATE_SUBSCRIBER`, `ARCHIVE_SUBSCRIBER`, `DELETE_SUBSCRIBER`, `RESTORE_SUBSCRIBER`,
`UPDATE_SERVICE`, `ARCHIVE_SERVICE`, `DELETE_SERVICE`, `RESTORE_SERVICE`,
`UPDATE_PLAN`, `ARCHIVE_PLAN`, `DELETE_PLAN`, `RESTORE_PLAN`,
`ARCHIVE_ROUTER`, `DELETE_ROUTER`, `RESTORE_ROUTER`,
`DELETE_GATEWAY_SETTINGS`, `RESET_SERVICE_BILLING_POLICY`,
`UPDATE_PPPOE_SETTINGS`, `RESET_PPPOE_SETTINGS`,
`REVOKE_VOUCHER`, `CANCEL_SUBSCRIBER_NOTIFICATION`, `DELETE_SUBSCRIBER_NOTIFICATION`.

CPE lifecycle changes are recorded in `platform.audit_log` as `ASSIGN_CPE`, `ARCHIVE_CPE`, `DELETE_CPE` or `REQUEST_CPE_ACTION`.

## Schema

The lifecycle columns are additive and idempotent:

- `subscribers.archived_at`
- `subscriber_services.archived_at`
- `pricing_plans.archived_at`
- `network_access_servers.archived_at`
- `hotspot_users.revoked_at`, `hotspot_users.revoke_reason`
- `subscriber_notifications.cancelled_at`, `subscriber_notifications.cancel_reason`
- `platform.cpe_devices.archived_at`
- `platform.acs_devices.archived_at`

Existing `platform.acs_devices` rows are backfilled into `platform.cpe_devices` and linked by `cpe_id`. Partial indexes keep normal list queries fast and enforce uniqueness only for live CPE mappings. No financial table receives a lifecycle column.

## Verification

Unit coverage lives in `tests/recordManagement.test.js` and `tests/cpe.test.js` and runs with `npm test`. It covers each edit, archive/hard-delete decision, restore, reason and confirmation validation, message terminal rules, voucher cleanup queueing, policy reset, network edit/reset, router/gateway/CPE lifecycle, CPE assignment and ACS actions, archived-service guards and authentication. Run `npm run lint` before committing.
