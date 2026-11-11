# NAS inventory and local PPPoE provisioning

This release provisions RouterOS v7 **local PPPoE secrets**. It does not install a
RADIUS server, enable RADIUS on a router, collect accounting, or configure a PPPoE
server/interface. Opt-in RADIUS integration is now available; see radius.md. Existing Hotspot
voucher workers continue to use their original environment-configured router.
Registered NAS inventory currently applies to the PPPoE workflow only.

All endpoints below require an admin bearer token under `/api/admin`.
Apply application startup migrations before using updated workers. Back up the
database and stop old processes first. No migration or router configuration was
applied to a live deployment during development.

## Router prerequisites

- RouterOS v7 REST must be enabled through HTTPS and reachable from the billing host.
- Its TLS certificate must match the registered hostname and be trusted by Node.js.
  For an internal CA, configure NODE_EXTRA_CA_CERTS in the service environment before
  starting Node. There is no certificate-verification bypass in this new client.
- Prepare the PPPoE server, IP pools, routing, NAT/firewall and a PPP profile on the
  router. The profile rate-limit must equal the plan snapshot and only-one must be yes.
- Use a dedicated router API account with the permissions required to read profiles,
  manage PPP secrets and disconnect active PPPoE sessions. Restrict access by firewall.
- Choose usernames not managed by RADIUS or another provisioning system on that NAS.

RouterOS references:
https://manual.mikrotik.com/docs/developer-guides/rest-api/
https://manual.mikrotik.com/docs/authentication-authorization-accounting/ppp-aaa/

## Register a NAS

`POST /routers`

```json
{
  "name": "edge-router-1",
  "host": "router1.internal.example",
  "port": 443,
  "api_username": "billing-api",
  "password": "REPLACE_WITH_ROUTER_API_PASSWORD"
}
```

Only IPv4/DNS host values are accepted, without scheme, path or userinfo; IPv6
inventory is not supported yet. HTTPS is mandatory and redirects are disabled.
Passwords are AES-GCM encrypted using the existing application encryption key.
`GET /routers` returns inventory without passwords. Creation and audit are atomic.
There are no router-edit/delete/credential-rotation endpoints in this release.

## Download a generated RouterOS setup script

`GET /routers/{router-uuid}/setup.rsc` returns a downloadable
`text/plain` RouterOS v7 script generated from the registered router, every
active plan and the restricted profiles used by enabled billing policies. In the
admin portal it is the **Setup script** action on the router row.

The generated file creates:

- the least-privilege `billing-api-group` and the registered API username;
- a generated CA/server certificate and HTTPS `www-ssl` on the configured port;
- an input firewall allow for the billing source followed by a drop for other
  HTTPS input;
- one PPP profile per active plan plus one Hotspot user profile per active plan,
  using the plan rate as `rate-limit`;
- the restricted renewal PPP profile(s), `billing-renewal` address list and
  DNS/portal-only firewall rules;
- walled-garden entries for the portal and mobile-money endpoints.

Operator inputs are emitted as variables at the top of the file. The stored
router password is never written into the script: `apiPassword` is always a
placeholder and the script stops if it is not replaced with at least 16
characters. `apiSource` comes from `MIKROTIK_API_ALLOWED_SOURCE` when set and is
otherwise a placeholder. `portalHost`/`portalIp` come from `PUBLIC_BASE_URL`;
a DNS hostname produces a portal address-list placeholder because the address
list needs an IP address.

The script is deliberately not a complete network deployment. It does not
create the PPPoE server/interface, IP pools, routing, NAT or hotspot server, and
it does not overwrite an existing API user password, certificate or profile.
Existing profiles with the same name are left unchanged. Review rule order
before importing: the restricted firewall rules are appended and must sit before
FastTrack or broad accept rules. Import, then run **Test connection** and verify
the profile rate and restricted access path before enabling automatic renewal.

## Configure a draft PPPoE service

Create a subscriber and PPPOE service through the subscriber APIs first, or in
one step with `POST /subscribers` and a `plan_id` (see subscribers.md). The
one-step onboarding sets the PPPoE username to the permanent PayBill account,
can create this configuration immediately when `nas_id` and `password` are given,
and can queue the first activation with `connect_now`.

To configure an existing draft service instead:
`POST /services/{service-uuid}/network`

```json
{
  "nas_id": "00000000-0000-4000-8000-000000000001",
  "username": "P0000000001",
  "password": "REPLACE_WITH_SUBSCRIBER_ACCESS_PASSWORD",
  "profile_name": "Plan-2M",
  "reason": "Configured from the approved customer service order"
}
```

Use the service's permanent billing account as the username so the subscriber
has one identifier for both PayBill and PPPoE. The admin portal pre-fills it; an
override exists for migrations but creates a second identifier to support.

Only DRAFT PPPOE services with an active pricing plan may be configured. The API
stores the encrypted access password and snapshots the plan speed at configuration
time. Later plan edits do not alter this expected rate. The router profile is
selected explicitly and must already have that exact rate-limit (case-insensitive)
and only-one=yes. Advanced bursting rate strings are not equivalent in this release.
A username may belong to only one configured service per NAS. Configuration is
create-only: password rotation and reassignment are future workflows.
Store subscriber credentials securely when entering them; no read endpoint returns
the password. The application does not send customer onboarding messages yet.

## Request activation or suspension

`POST /services/{service-uuid}/network-state`

```json
{"action":"ACTIVATE","reason":"Manual activation approved after customer onboarding"}
```

Actions are ACTIVATE or SUSPEND, with a 10–1000 character reason. Activation is
accepted from DRAFT, SUSPENDED or ERROR; suspension from ACTIVE or ERROR. This is
manual operator authorization. A service can additionally opt into automatic
renewal and depletion control with a billing policy; without a policy, only this
manual action changes PPPoE access. The API does not infer a paid PPPoE subscription
from a Hotspot voucher.

A request commits its job, pending service state and admin audit together, returning
202. Duplicate in-flight requests return 409. The existing reconciliation worker now
processes one due service-network job per pass alongside Hotspot jobs; no additional
worker deployment is needed. Embedded mode or `npm run worker:reconcile` must run.
Default polling cadence is RECONCILIATION_INTERVAL_MS (30 seconds).

Each job also stores `target_mode` (`PAID`, `RESTRICTED`, `HOLD` or `DISCONNECTED`).
`DISABLE` is shared by manual holds and billing disconnects, so the worker uses the
stored target rather than inferring intent from the operation. Older pending jobs
without a target fall back to the previous mapping (DISABLE to HOLD).

Activation: DRAFT/SUSPENDED/ERROR -> PROVISIONING -> ACTIVE after successful router
configuration. Suspension: ACTIVE/ERROR -> SUSPEND_PENDING -> SUSPENDED only after
both the local secret is disabled and matching active PPPoE sessions are removed.
ACTIVE means the requested configuration was applied, not that a subscriber is online.

The RouterOS secret comment must be `billing-service:{service-uuid}`. Existing
accounts without that ownership marker, or with another PPP service type, are never
overwritten. Activation uses PUT to create and PATCH to update an owned secret.
Suspension refuses to disconnect an active account when there is no owned local
secret, so it cannot silently take over an unrelated RADIUS/remote account.

## Retry and observation

`GET /services/{service-uuid}/network` returns service state, NAS, username, profile
and the newest 50 jobs, excluding passwords. Router errors retry every 30 seconds,
up to eight attempts. Exhaustion sets job FAILED and service ERROR with a worker
audit record. After fixing the cause, an explicit ACTIVATE/SUSPEND from ERROR creates
a new audited job. ERROR can represent partial application; inspect router and job
history before choosing the intended action.

The worker holds database job/service row locks during bounded router calls. Crash
releases locks and leaves committed PENDING work eligible. Router changes cannot be
rolled back by PostgreSQL: if the router succeeded and DB commit failed, the worker
replays its owned-secret command. No job credentials are copied into the job table.
A very large number of active sessions may make suspension take multiple calls.

## Limits and validation

The original local-mode phase excludes IPAM, MAC/CPE binding,
TR-069, policy upgrades, invoice/dunning triggers, NAS health polling and credential
rotation. Audit/HTTP/state-machine/RouterOS adapter tests use mocked PostgreSQL and
RouterOS. Validate schema upgrades, concurrency, certificates, profile semantics and
actual PPPoE activation/disconnect against a lab router before production deployment.
