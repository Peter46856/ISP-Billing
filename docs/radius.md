# FreeRADIUS bridge and accounting

This phase adds an opt-in FreeRADIUS 3.2.x HTTP authorization/accounting bridge for
PPPoE. It does not embed a UDP RADIUS server in Node or install/reconfigure a router.
LOCAL PPPoE remains the default. No live NAS was changed while implementing this.

## Architecture and trust boundaries

The NAS authenticates to FreeRADIUS using its client definition/shared secret.
FreeRADIUS calls `/internal/radius/authorize` over a private HTTP connection with
Basic username `billing` and password RADIUS_BRIDGE_TOKEN. The Node middleware
requires a configured token of at least 32 characters AND an allowlisted socket
peer. Forwarded-IP headers cannot bypass this. Admin bearer tokens are not bridge
credentials. The bridge is disabled by default.

The known-good PPP password is decrypted only for a trusted FreeRADIUS authorization
response. PAP/CHAP credential verification stays in FreeRADIUS; the API never sets
Auth-Type Accept. JSON attributes include do_xlat=false, and the module configuration
also sets do_xlat=no so credentials are literal strings, not expansion expressions.
Responses are no-store. Do not enable response/body logging or debug production
credentials in FreeRADIUS, proxies or APM agents.

## Lab setup

1. Back up PostgreSQL, stop old processes and run app startup migration before new
   workers. Added columns: NAS radius_source_ip/radius_enabled and config auth_mode;
   new tables: radius_accounting_events and radius_sessions.
2. Generate a strong random RADIUS_BRIDGE_TOKEN and set it in the application and
   FreeRADIUS service environments. The `.env` used by Node is not automatically
   loaded by FreeRADIUS. Default bridge peer allowlist is 127.0.0.1,::1.
3. Use FreeRADIUS 3.2.x with rlm_rest, expr, pap, chap, acct_unique and always enabled.
   On Ubuntu, install the separate `freeradius-rest` package.
   The configuration templates in deploy/freeradius are lab starting points, not a
   validated installed deployment. Validate with `freeradius -XC` (or `radiusd -XC`)
   on your target distribution before starting the service.
4. Install billing_rest.conf as a named module and billing-site.conf as a dedicated
   virtual server. It initially binds loopback; change to the private NAS-facing IP
   after firewall review, with no competing listeners on those ports. Configure each
   NAS as an explicit RADIUS client using clients.conf.example and a separate strong
   shared secret, require_message_authenticator=yes. Do not use an any-client range.
5. The supplied module uses loopback HTTP for co-located processes. If FreeRADIUS
   runs elsewhere, use verified HTTPS to the bridge and explicitly allow the actual
   socket peer; do not expose the cleartext known-good password across a LAN via HTTP.
   Keep `/internal/radius/*` off public tunnels/reverse proxies. Do not route it through
   a shared public ingress whose IP would become a trusted bridge peer.
6. Configure RouterOS RADIUS PPP support, accounting and interim updates using your
   supported firmware syntax. Use a patched firmware and matching client shared
   secret; the bridge does not manage UDP ports or secrets. Lab-test PAP/CHAP through
   the dedicated server; MS-CHAP/EAP are not configured by this template.

Official references used:
- FreeRADIUS 3.2 rest module: https://github.com/FreeRADIUS/freeradius-server/blob/v3.2.x/raddb/mods-available/rest
- FreeRADIUS 3.2 expansions: https://www.freeradius.org/documentation/freeradius-server/3.2.9/unlang/xlat/builtin.html
- RouterOS RADIUS: https://manual.mikrotik.com/docs/authentication-authorization-accounting/radius/
- RouterOS PPP AAA: https://manual.mikrotik.com/docs/authentication-authorization-accounting/ppp-aaa/

## Bind a registered NAS

Admin `POST /api/admin/routers/{nas-uuid}/radius`:

```json
{"source_ip":"192.0.2.10","reason":"Approved private lab NAS integration"}
```

Use the actual IPv4 RADIUS packet source as observed by FreeRADIUS, not a
NAS-IP-Address attribute supplied inside the packet. The module forwards
Packet-Src-IP-Address. Each source binds to one NAS; source-IP reassignment is not
supported. Creation and audit are atomic. NAT multiplexing multiple NAS behind the
same source and proxy RADIUS chains are unsupported by this identity scheme.
A NAS being marked radius_enabled is operator intent, not a successful live probe.

## Configure and activate a RADIUS service

Create a new DRAFT PPPOE service, then use the existing network configuration API:

```json
{
  "nas_id":"00000000-0000-4000-8000-000000000001",
  "username":"customer-0001",
  "password":"REPLACE_WITH_ACCESS_PASSWORD",
  "profile_name":"Plan-2M",
  "auth_mode":"RADIUS",
  "reason":"Approved centrally authenticated subscriber"
}
```

Configuration requires the NAS RADIUS binding. Activate using the existing audited
network-state ACTIVATE request. The worker checks bridge configuration, NAS intent,
absence of a shadow local PPP secret and the matching router profile/rate policy.
It creates no local secret. After successful preflight, ACTIVE DB state permits
FreeRADIUS authorization. This does not prove FreeRADIUS connectivity or an online
subscriber. Existing LOCAL configurations cannot be converted by this create-only
endpoint; migration requires a separate reviewed workflow to avoid local fallback.

Only ACTIVE, RADIUS-mode PPPOE service credentials are returned for the exact bound
NAS and username. Reply attributes include Mikrotik-Rate-Limit, Mikrotik-Group and
Acct-Interim-Interval=300. PAP/CHAP verification must then succeed in FreeRADIUS.
An outage rejects authorization rather than falling back to a permissive account.

SUSPEND moves DB state to SUSPEND_PENDING immediately, denying new authorization.
The worker removes matching active PPPoE sessions through the NAS API and records
SUSPENDED after success. Failed disconnects retain pending/error visibility; no
RADIUS CoA/Disconnect packets are sent in this version.

## Accounting persistence

The bridge accepts Start, Interim-Update and Stop from FreeRADIUS. The module supplies
Acct-Unique-Session-Id (generated by acct_unique), Acct-Session-Id, packet-source NAS,
username, duration, 32-bit octets/gigawords, event timestamp, delay and framed IPv4.
It forwards an explicit allowlist, excluding subscriber passwords.

Events must match a configured RADIUS service on the NAS, but are accepted after
suspension so final Stop packets are not lost. Stable event fingerprints deduplicate
retransmissions. Event storage and session projection commit together. Same-session
updates serialize with a transaction advisory lock; service identity conflicts reject.
Counters use NUMERIC(20,0), combining 32-bit octets and gigawords exactly. Session
updates use maxima, never sum cumulative interim totals. A Stop remains closed even
if Start/Interim arrives later; counters never decrease. Stale IP updates cannot
replace a newer observed address.

If Event-Timestamp is absent/zero, receive time minus Acct-Delay-Time is used.
Session start is inferred from event time minus session duration, not guaranteed to
be the exact connection timestamp. Attributes/counters come from a trusted NAS and
are not independently verified usage measurements. Direction is stored as raw RADIUS
input/output rather than labelled upload/download; validate NAS direction conventions
before presenting customer charts or billing for usage.

HTTP 204 is returned only after persistence or a confirmed duplicate. Database errors
return 503; the site template suppresses Accounting-Response on failure so a NAS may
retry. This is not a durable NAS/FreeRADIUS outage spool: add a FreeRADIUS detail spool
and replay policy before relying on prolonged-outage recovery.

## Session visibility and limits

Admin `GET /api/admin/services/{service-uuid}/sessions` returns the newest 100 sessions.
Counters/duration are decimal strings to avoid JavaScript precision loss. An open
session with no update for 15 minutes is labelled stale, not proven online or closed.
Timestamped Accounting-On/Off recovery and Class-correlated session-ID reuse are
now supported; see radius-reboot-recovery.md. Sessions without Class still require
distinct wire IDs and are never automatically reopened.
Central login reservations and audited manual stale-session closure are now
available; see radius-concurrency.md. Router profile only-one is a local-mode
safeguard and must not be treated as centralized RADIUS concurrency enforcement.
No quota charging or automatic usage-based billing is enabled by these counters.

## Fraud signals

The accounting template also forwards `Calling-Station-Id` when a NAS supplies it.
The billing application records review-only alerts when an account has current sessions
from different caller identities, or when two services report the same current PPPoE
IPv4 address. This is evidence for a human review, not proof of fraud and never causes
automatic disconnection. ISP administrators resolve alerts with an audited reason in
**Fraud review**. Do not claim caller-device detection is active until the NAS and
FreeRADIUS logs demonstrate that `Calling-Station-Id` is actually present.

## Validation and rollout

The HTTP authorization/authentication boundary, normalization, event deduplication,
SQL projection contract and local/RADIUS adapter branches have unit/HTTP tests.
An isolated Ubuntu WSL lab has now validated PostgreSQL migrations, installed
FreeRADIUS configuration, real PAP/CHAP packets and accounting/outage recovery. See
integration-lab.md for evidence and the remaining hardware-specific limits.
Use a disposable database and NAS: test valid/invalid PAP and CHAP, suspension during
an active session, loss/reordering/duplication of accounting, gigaword rollover,
NAS source spoofing, FreeRADIUS/API/DB outages, and router reboot before deployment.
