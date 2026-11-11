# Centralized RADIUS admission and stale-session recovery

This release adds per-service login admission limits and conservative accounting
recovery. It does not promise an absolute live router-session count under packet
loss, a misconfigured NAS, or a malicious/compromised trusted RADIUS bridge.

## Upgrade coordination

Apply the additive schema with the app migration and deploy BOTH updated FreeRADIUS
module and virtual-server templates before resuming authentication. Authorization
now requires `policy_version=2`, supplied by the updated module. An older module is
rejected instead of silently omitting post-auth admission enforcement. Run the
configuration validation and integration lab before production rollout. Existing
online sessions are not automatically disconnected by this upgrade.

Existing service configurations get max_sessions=1. LOCAL PPPoE provisioning is
unchanged. This limit applies to one RADIUS service, not all services sharing a phone
number or all subscriptions of one subscriber. Services are still bound to one NAS.

## Admission lifecycle

1. Authorization checks ACTIVE service/NAS binding and returns known-good password
   material to trusted FreeRADIUS plus a fresh `billing:{UUID}` Class cookie.
2. FreeRADIUS verifies PAP/CHAP. Only its successful post-auth path calls the private
   `/internal/radius/admit` endpoint. Wrong passwords do not reserve capacity.
3. Admission rechecks ACTIVE status and locks the service row. Open accounting
   sessions plus unclaimed unexpired reservations are counted atomically against
   max_sessions. A full service is denied before Access-Accept is sent.
4. A successful admission reserves one slot for five minutes. Retrying that same
   live token is idempotent; it does not create another slot. Tokens already expired,
   used by another service, or associated with closed sessions cannot be revived.
5. The NAS must echo the Access-Accept Class unchanged into accounting. Start,
   Interim or Stop atomically associates the reservation with the accounting session.
   It then counts as a session, not both a session and a reservation. Stop releases
   session capacity. Reservations and accounting serialize on the same service lock.

Do not call admission from an authorize or reject policy. Do not override the
module's `control:Tmp-String-0` before post-auth; it carries the same cookie returned
in Class. Basic bridge authentication and socket allowlisting remain mandatory.

Unclaimed reservations expire automatically in eligibility queries; no periodic
cleanup worker is required to release those slots. Records remain for diagnostics.
If accounting arrives late after expiry, it is retained and may reveal more live
sessions than the limit. If accounting is missing indefinitely, the application
cannot know whether an accepted connection exists. Five-minute reservations mitigate
the Access-Accept-to-Start gap, but cannot remove this network-observability limit.
A valid Class must belong to the same NAS/service and cannot claim multiple sessions.

Accounting without Class remains accepted for pre-upgrade/legacy sessions and
counts conservatively as open usage. It cannot consume a pending reservation, so
missing Class echo can temporarily double-count capacity. Fix NAS Class handling;
do not raise limits just to hide an accounting integration error.

## Change the service limit

Admin `PUT /api/admin/services/{service-uuid}/radius-policy`:

```json
{"max_sessions":2,"reason":"Approved concurrent access for two customer devices"}
```

Accepts integer limits 1–16 for RADIUS-mode services. The prior/new limit, operator
and reason are audited in the same transaction. Lowering the limit does not
terminate existing sessions; subsequent admissions wait until capacity is available.

Admin `GET /api/admin/services/{service-uuid}/login-reservations` shows the latest
100 reservation timestamps, expiry and associated unique-session IDs, excluding
cookies and access passwords. `GET /api/admin/services/{service-uuid}/network`
includes the current max_sessions value.

## Recover a stale accounting session

An open session with no accounting update for over 15 minutes remains counted. It
is NOT automatically closed: a quiet accounting feed does not prove disconnection.
Inspect the actual NAS/session state or independently confirm a completed router
reboot/disconnection first. Then use:

`POST /api/admin/radius-sessions/{session-uuid}/close-stale`

```json
{
  "confirmed_disconnected":true,
  "reason":"Verified the router no longer has this PPPoE session after recovery"
}
```

The API requires a stale OPEN record and an explicit boolean confirmation. Recent
or already-closed sessions return 409. Closure sets stop_source=ADMIN_CONFIRMED,
preserves byte/duration totals and writes an audit entry atomically. Audit failure
rolls the closure back. It sends NO router disconnect request. Its closure time is
the administrator's accounting correction time, not a measured NAS logout time.

A later accounting Stop can still update final cumulative counters. A delayed Start
or Interim cannot reopen a closed record. Late Stop data does not overwrite an
ADMIN_CONFIRMED provenance label. Session listings include stop_source to distinguish
operator correction from ACCOUNTING_STOP.

Timestamped Accounting-On/Off boundary recovery and Class-based separation of
reused session IDs are now available; see radius-reboot-recovery.md. Bulk force-clear
and verified NAS probing remain future work. A physical reboot without a validated
accounting event is not an automatic instruction to clear all sessions.

## Validation

Unit/HTTP tests exercise admission decisions, token parsing, policy validation,
stale closure, authentication and audit-error behavior. The isolated PostgreSQL/
FreeRADIUS lab additionally exercises concurrent admissions, Class-correlated
accounting, reservation expiry, stale closure and real PAP/CHAP capacity decisions.
See integration-lab.md for the latest run and remaining router-specific limits.

Primary protocol references:
- https://wiki.freeradius.org/features/Post-Auth
- https://manual.mikrotik.com/docs/authentication-authorization-accounting/radius/
