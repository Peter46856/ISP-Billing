# NAS accounting-boundary and reboot recovery

RADIUS Accounting-On and Accounting-Off describe NAS-wide accounting boundaries.
The bridge now accepts these events separately from subscriber Start/Interim/Stop;
they do not require a username or session ID. They are trusted only after FreeRADIUS
validates the NAS packet and the existing authenticated private HTTP bridge forwards
the registered packet-source IP. No router commands, service billing changes or
physical reboot requests are sent by this feature.

## Safe boundary rules

An automatic boundary requires an explicit Event-Timestamp that is non-future,
no older than seven days and a valid Unix timestamp. Missing, malformed, future and
older timestamps are persisted as REVIEW without clearing anything. HTTP 204 means
durable receipt, including REVIEW; it does not imply a boundary was applied.

A registered NAS starts with accounting state UNKNOWN for backward compatibility.
A valid Accounting-Off marks it OFF and denies new authorization/admission. A later
valid Accounting-On marks it ON. These accounting states are not reachability probes.
Configure reliable time synchronization and accounting on the NAS; no On packet
means there is no automatic proof that an OFF NAS has resumed service.

Only events strictly newer than the stored boundary are applied. Duplicates are
idempotent, while older or equal timestamps are retained as IGNORED and cannot move
state backwards. Equal-timestamp On/Off ordering is intentionally not guessed:
a later timestamped On is needed to resume an OFF NAS.

For an applied boundary:

- Only open accounting sessions with last_event_at strictly BEFORE the boundary
  are closed; stop_source becomes NAS_RESET. Counters/duration are preserved.
- Only older unclaimed reservations, or older reservations associated with a session
  last observed before the boundary, are cancelled. Newer admissions/sessions survive.
- Session closures, reservation cancellations, NAS state, immutable NAS-event record
  and audit entry commit atomically. Audit failure rolls back the whole operation.

The worker locks affected service rows in order, then locks the NAS boundary without
blocking foreign-key checks. Accounting/admission re-read NAS state after acquiring
service locks. This prevents a delayed event from clearing capacity that newer
session activity has already established.

Boundary precision is limited by NAS clock accuracy and RADIUS whole-second time.
Same-second resources may be preserved conservatively. Do not fabricate an event's
timestamp from its arrival time. Where a device cannot supply a trustworthy event
time, investigate REVIEW and use audited confirmed stale-session closure instead.

## Reused NAS session identifiers

A NAS may reuse its Acct-Session-Id/Acct-Unique-Session-Id after reboot. For correlated
sessions the application now uses the Class admission cookie plus the wire unique
ID to derive an internal session key. A new login with a new Class gets a separate
history row even when the NAS reuses its wire IDs. The original wire ID remains in
wire_unique_session_id and the displayed session_id remains the NAS's value.

The migration backfills previously recorded Class correlations from reservation
records, retaining existing internal IDs. Delayed accounting for an older Class
updates its older history, never a new login. A cancelled old admission cannot
reopen its session, even if a delayed packet lacks a trustworthy event timestamp.
An old packet that predates a known boundary cannot create an orphan open record.
Packets older than a boundary also cannot close a session already observed after it.

Legacy accounting without Class remains supported conservatively, but cannot safely
distinguish reused wire IDs across reboots. Closed records are never automatically
reopened. Correct Class echo is required for automatic new-generation separation.

## Operator visibility

Admin `GET /api/admin/routers/{nas-uuid}/radius-events` lists the latest 100 events:
status, timestamp, APPLIED/IGNORED/REVIEW outcome, detail and number of sessions closed.
The route requires the existing admin bearer token. `GET /api/admin/routers` includes
radius_accounting_state and radius_reset_at. Session listings expose stop_source
and wire_unique_session_id; reservation listings include cancelled_at.

An OFF NAS with missing/invalid On events requires fixing NAS clock/accounting and
receiving a newer valid On. There is no force-online API, automatic network probe,
bulk force-clear action or guessed boot timestamp in this release.

## Upgrade and validation

Back up PostgreSQL and apply startup migration before starting the updated app and
workers. No new RADIUS token, gateway credential or template version beyond the
existing policy_version=2 integration is required. The current module already
forwards Event-Timestamp; NAS firmware must actually emit it.

The isolated lab tests real timestamped Accounting-Off/On packets, denial/resumption
of login, duplicate/older boundary replay, new Class with reused IDs, and delayed
old-generation accounting. PostgreSQL checks exercise selective closure, orphan
prevention, migration compatibility and rollback of an injected recovery audit error.
Unit tests cover validation and fail-closed decisions. MikroTik-specific behavior
is still unverified because no spare router/CHR is available.

References:
- https://www.rfc-editor.org/info/rfc2866/
- https://www.rfc-editor.org/errata/eid4485
