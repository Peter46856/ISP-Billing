# WebCom ISP Billing System

Self-hosted hotspot billing and network operations for MikroTik RouterOS v7,
with M-Pesa Daraja and Airtel Money/aggregator payment support.

## What changed in this revision

This revision closes every gap identified in the prior assessment:

| Gap | Resolution |
|---|---|
| Startup-breaking `./db` vs `database/index.js` mismatch | Single canonical path: `db/index.js`, referenced consistently as `require('../db')` / `require('./db')` everywhere. Verified by booting `server.js` (see `npm start`). |
| Missing public APIs (plans, initiate, status) | `controllers/publicController.js` + `routes/publicRoutes.js` — `GET /api/packages`, `POST /api/payments/initiate`, `GET /api/status/:id`. |
| No payment-initiation service | `services/mpesaService.js` (Daraja OAuth + STK push) and `services/aggregatorService.js` (Airtel/card via aggregator). |
| No admin authentication | `middleware/auth.js` (JWT + bcrypt), `routes/adminRoutes.js`, all gateway/plan endpoints protected. |
| Voucher passwords in plaintext | AES-256-GCM encryption at rest (`utils/crypto.js`); decrypted only in-memory for router provisioning or one-time portal display. |
| Router failures only logged | `provisioning_queue` table + `workers/reconciliationWorker.js` with exponential backoff, up to `RECONCILIATION_MAX_ATTEMPTS`. |
| No expiry worker | `workers/expiryWorker.js` disconnects + removes expired MikroTik users and marks stale PENDING transactions as TIMEOUT. |
| No tests | `tests/` — Jest + Supertest, 27 tests covering crypto, phone normalization, auth, and public API contracts. Run with `npm test`. |
| No deployment config | `Dockerfile`, `docker-compose.yml`, `ecosystem.config.js` (PM2), `deploy/systemd/*.service`. |
| No health checks | `GET /health` — checks DB connectivity and router reachability. |
| No rate limiting | `middleware/rateLimiter.js` — separate limits for public API, payment initiation, webhooks, and admin routes. |
| No request logging | `pino` + `pino-http` structured JSON logging throughout, with automatic secret redaction. |
| M-Pesa trust relies on unconfigured infra | `middleware/verifyMpesaSource.js` (app-level IP allowlist, defense-in-depth) **plus** this README's Cloudflare Tunnel / Nginx sections, which are the actual network-level control. |

## Project structure

```
hotspot-billing/
├── config/env.js                  # validated environment config
├── db/
│   ├── schema.sql                 # full DDL
│   └── index.js                   # connection pool + migration runner (canonical path)
├── middleware/
│   ├── auth.js                    # JWT admin auth
│   ├── rateLimiter.js
│   ├── verifyAggregatorSignature.js
│   └── verifyMpesaSource.js
├── utils/
│   ├── crypto.js                  # AES-256-GCM for secrets at rest
│   ├── logger.js                  # pino structured logging
│   └── phoneNormalizer.js
├── services/
│   ├── mpesaService.js            # Daraja OAuth + STK push
│   ├── aggregatorService.js       # Airtel/card charge initiation
│   ├── voucherGenerator.js
│   ├── mikrotikClient.js
│   ├── mikrotikService.js
│   └── transactionProcessor.js
├── workers/
│   ├── expiryWorker.js            # disable/remove expired vouchers
│   ├── reconciliationWorker.js    # retry failed router provisioning
│   └── subscriberNotificationWorker.js # deliver queued subscriber SMS
├── controllers/
│   ├── webhookController.js
│   ├── publicController.js
│   ├── adminController.js
│   └── healthController.js
├── routes/
│   ├── webhookRoutes.js
│   ├── publicRoutes.js
│   └── adminRoutes.js
├── public/login.html              # captive portal
├── tests/                         # Jest + Supertest
├── deploy/
│   ├── mikrotik/init-hotspot-billing.rsc
│   └── systemd/*.service
├── Dockerfile
├── docker-compose.yml
├── ecosystem.config.js            # PM2
└── server.js
```

## Setup

```bash
npm install
cp .env.example .env
# Fill in .env — see the generator commands inline in .env.example for
# JWT_SECRET, ADMIN_PASSWORD_HASH, and VOUCHER_ENCRYPTION_KEY.
#
# Before exposing the app, work through docs/production-security.md:
# rotate any credential that was ever committed, populate the M-Pesa
# allowlists, set TRUST_PROXY and PUBLIC_BASE_URL correctly, and complete
# the pre-flight checklist.
```

Generate the required secrets:

```bash
# JWT signing secret
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"

# Voucher encryption key (must be exactly 64 hex chars / 32 bytes)
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# Admin password bcrypt hash
node -e "require('./middleware/auth').hashPasswordCli('YourStrongAdminPassword')"
```

Run the RouterOS init script (`deploy/mikrotik/init-hotspot-billing.rsc`) on
your MikroTik router first — see inline comments for the exact steps.

Start the app:

```bash
npm start
# or, for workers as separate processes:
RUN_WORKERS_EMBEDDED=false npm start
node workers/expiryWorker.js &
node workers/reconciliationWorker.js &
node workers/subscriberNotificationWorker.js &
```

Run tests:

```bash
npm test

# Live-server smoke checks (requires the local database)
npm run test:smoke
```

See [`docs/testing.md`](docs/testing.md) for the full matrix: unit and
real-Postgres integration suites, coverage gates, preflight failure drills, the
automated local smoke test (health, token routes, error codes, request ids), and
the staging-only drills.

## Deployment options

- **Docker Compose** (recommended for a clean, reproducible box): `docker compose up -d --build`. Postgres and the app are on an internal network only; nothing but the app's port is exposed, and only to `127.0.0.1`.
- **systemd** (bare-metal Linux appliance): copy `deploy/systemd/*.service` to `/etc/systemd/system/`, adjust `WorkingDirectory`/`User`, then `systemctl enable --now hotspot-billing hotspot-billing-expiry-worker hotspot-billing-reconciliation-worker` (only needed as separate units if `RUN_WORKERS_EMBEDDED=false`).
- **PM2**: `pm2 start ecosystem.config.js`.
- **Windows**: use NSSM to wrap `node server.js` as a service — see prior guidance in this conversation for exact steps; the app code itself is OS-agnostic.

## Exposing webhooks to the internet

The app never accepts inbound internet connections directly. Front it with
**Cloudflare Tunnel** (outbound-only, no port-forwarding) or a cheap VPS +
WireGuard + Nginx reverse proxy that only forwards `/webhooks/*`. Populate
`MPESA_CALLBACK_URL` and your aggregator's webhook URL with that public
tunnel/proxy domain. Populate `MPESA_TRUSTED_IPS` (and
`MPESA_C2B_TRUSTED_IPS` for C2B) with Safaricom's current Daraja outbound
ranges as a second layer of defense — the real network isolation is the
tunnel/proxy only forwarding specific paths.

Callback source verification is fail-closed in production: an untrusted
source gets **403**, and an empty `MPESA_TRUSTED_IPS` gets **503** instead of
being silently acknowledged. The C2B allowlist always rejects an empty or
malformed list. Set `TRUST_PROXY=true` only when the proxy/tunnel actually
overwrites `X-Forwarded-For`; otherwise clients could spoof their IP. See
[`docs/production-security.md`](docs/production-security.md) for the full
rotation and pre-flight procedure.

## Monitoring

- `GET /health` — wire this into your reverse proxy's upstream health check, Docker's `HEALTHCHECK`, or an external uptime monitor. Returns `503` if the database is unreachable.
- `GET /health/attention` — token-protected operator check; returns `503` plus a JSON report when something needs attention (stuck payments, queue failures). Hidden with `404` when `OPS_HEALTH_TOKEN` is empty.
- `GET /metrics` — token-protected Prometheus text exposition: HTTP counters/latency histogram, process memory/uptime, database health, and per-schema payment/provisioning/notification backlogs. Hidden with `404` when `OPS_HEALTH_TOKEN` is empty. See [`docs/operations.md`](docs/operations.md#4-metrics-and-alerting) for scrape config and alert rules.
- Structured JSON logs (pino) — ship `journalctl -u hotspot-billing -o json` or the Docker container's stdout to your log aggregator of choice (Loki, CloudWatch, etc.). Secrets are redacted automatically. Every request carries a validated `X-Request-Id` (also included in error responses) for correlation.
- `GET /api/admin/provisioning-queue` (authenticated) — surfaces any voucher stuck retrying or permanently failed router provisioning, for manual operator follow-up.
- `GET /api/admin/transactions?status=PENDING` — spot-check for transactions not resolving.

## Backup & migration strategy

- **Go-live preflight**: `npm run preflight` checks database reachability, pending/drifted migrations, `pg_dump`/`pg_restore`, backup-directory writability, off-box upload config, `OPS_HEALTH_TOKEN`, M-Pesa allowlists and callback URL, worker topology, and HTTP timeout settings. It is read-only and exits non-zero on failures (`--strict` also fails on warnings, `--json` is machine-readable). Run it on staging and after every infrastructure deploy. See [`docs/operations.md`](docs/operations.md#0-go-live-preflight) and the full six-step [`docs/go-live-checklist.md`](docs/go-live-checklist.md).
- **Database backups**: `npm run db:backup` writes a compressed `pg_dump`, verifies it with `pg_restore -l`, writes a SHA-256 sidecar, prunes old dumps, and optionally uploads off-box via `BACKUP_UPLOAD_COMMAND`. Configure `BACKUP_DIR`, `BACKUP_RETENTION_DAYS` (default 14), and an off-box target. The bundled `deploy/systemd/hotspot-billing-backup.timer` runs it nightly at 02:00. Test restores into a scratch database using the drill in [`docs/operations.md`](docs/operations.md#2-backups-and-restore-drills).
- **Schema migrations**: `db/schema.sql` and `db/platform.sql` remain the idempotent baseline and re-run safely on every startup. New schema changes belong in forward-only, checksummed files under `db/migrations/tenant/` or `db/migrations/platform/` — never edit an applied migration. Preview with `npm run db:migrate -- --dry-run` and apply with `npm run db:migrate`. Full workflow: [`docs/operations.md`](docs/operations.md#1-schema-migrations).
- **Data retention**: the retention worker deletes only terminal rows (processed events, sent notifications, finished jobs) older than the configured window; audit logs default to keep-forever. Tune with `RETENTION_*`. See [`docs/operations.md`](docs/operations.md#3-data-retention).
- **Entity parity and immutability**: customer/plan/service/receipt field completion, invoice itemisation, append-only expenses, support tickets, storage-only traffic logs, derived balances/P&L and append-only platform settlement are described in [`docs/entity-parity.md`](docs/entity-parity.md).
- **Secrets rotation**: rotating `VOUCHER_ENCRYPTION_KEY` requires re-encrypting every stored ciphertext before removing the old key. Use `node scripts/rotate-encryption-key.js --dry-run` first, then run it without the flag during a maintenance window with workers stopped; it covers voucher, router, gateway, WhatsApp and ACS secrets across `public`, every tenant schema, and `platform`. Rotating `JWT_SECRET` immediately invalidates all admin sessions (acceptable — re-login is cheap). Full procedure: [`docs/production-security.md`](docs/production-security.md).

## Security notes

- Voucher passwords: AES-256-GCM at rest, decrypted only in-memory for router provisioning or a single one-time portal disclosure (`credentials_delivered_at` grace window in `hotspot_users`).
- Admin API: single-account JWT model appropriate for a self-hosted single-operator box. Extend to a full `admin_users` table if you need multiple operators with different roles.
- Gateway secrets (`gateways_config.credentials_json`): sensitive sub-fields (`consumer_secret`, `passkey`, `webhook_secret`, `router_pass`, `api_key`) are individually encrypted before storage; the admin API never echoes them back, only redacted placeholders.
- Rate limiting is per-IP; on a hotspot LAN this is effectively per-device since MikroTik NATs each client individually.

## Revenue correctness update

Successful payments retain `transactions.reference_id` (the checkout/reference used
by portal polling); provider receipts are stored separately in `receipt_reference`.
Callbacks are scoped to their provider and verify the original phone and amount.
Failures only transition PENDING payments; duplicate success does not issue a voucher.

Payment completion, voucher creation, and the CREATE_OR_UPDATE provisioning command
commit together. The reconciliation worker now owns provisioning, so it must run
(embedded or separately) for paid vouchers to become usable. The portal continues
polling until router provisioning is confirmed. Run the normal application startup
migration before starting updated standalone workers. Stop older app/worker processes
before upgrading; mixed versions use incompatible receipt handling.

The additive migration creates the receipt column/index and worker claim tokens.
Abandoned PROCESSING jobs become eligible after ten minutes; ownership tokens prevent
an older claim from completing a newer claim. Router commands remain at-least-once,
so a crash after a router call may repeat that command. Back up the database before
upgrading. Historical checkout IDs previously replaced by receipts are not restored
by this migration and require provider/callback-specific recovery.

Remaining roadmap: gateway settlement reconciliation;
activation-based validity and price/policy snapshots; subscriber/service records and
RADIUS/PPPoE; financial ledger, invoices, allocations and dunning; RBAC/MFA; support
and outage notifications; ACS integration. Existing voucher validity still starts at
payment completion. Late success after TIMEOUT remains an exception requiring review.


## Durable payment event inbox

Authenticated/allowlisted webhook routes now store callback payloads in
`payment_events` before acknowledging delivery. Platform (software-subscription)
callbacks use the same pattern in `platform.payment_events`, so the route never
settles money inline. Storage failure returns HTTP 503; processing failure no
longer silently acknowledges and loses a callback. Exact semantic JSON
redeliveries (object key order ignored, array order preserved) are deduplicated
per provider. Existing source/signature middleware still runs before storage;
this feature does not replace proper production callback authentication.

The payment event worker processes stored events and retries transient failures
at 30-second intervals, up to eight attempts. It uses row locks with SKIP LOCKED,
so process termination releases the claim automatically. A crash after settlement
but before marking the event processed replays through existing settlement
idempotency. Different payloads about the same payment remain separate events.
Malformed callbacks, reversals, and exhausted retries become REVIEW exceptions.
Late success after a terminal payment state still requires review; this release
never automatically refunds, reverses service, or overrides terminal states.

Operator visibility (admin bearer token required):

- `GET /api/admin/payment-events` lists the latest 100 REVIEW events.
- `GET /api/admin/payment-events?status=PENDING` shows queued/retrying events.
- `GET /api/admin/payment-events?status=PROCESSED` shows processed events.

The endpoint returns metadata and errors, excluding raw payment payloads. Payloads
contain payment PII and require restricted database access, protected backups,
and an operator-defined retention policy. There is no automated retention deletion; preserve records during investigation.
Audited exception disposition is available as described in docs/reconciliation.md.

Deployment: stop old processes, back up PostgreSQL, then start the updated app to
apply the additive schema before updated standalone workers. Embedded workers
include the payment worker automatically. For separate processes, run
`npm run worker:payments` in addition to expiry/reconciliation workers. PM2 includes
`hotspot-billing-payment-worker`; systemd has
`deploy/systemd/hotspot-billing-payment-event-worker.service`. Ensure the migration
finishes before enabling that service. Do not run standalone workers if embedded
mode is enabled unless intentionally operating multiple consumers.

This is callback recovery and exception visibility, not settlement reconciliation:
provider status queries, bank/settlement statement imports, missing-payment
investigation, and an audited exception-resolution workflow remain to be built.
Tests use mocked database/provider calls; live PostgreSQL rollback, process-crash,
and gateway delivery behavior still require integration testing.


## Reconciliation and exception operations

See [the operator guide](docs/reconciliation.md) for audited callback retry/dismissal,
normalized statement imports, and on-demand M-Pesa Daraja STK status queries. These
APIs require admin authentication. Apply the additive schema through normal app
startup before using them. No new gateway credentials are required for STK queries;
they reuse the existing Daraja OAuth credentials, shortcode, passkey and environment.
This release adds no scheduled upstream polling and makes no automatic financial
adjustments from a statement or status-query observation.


## Subscriber and service foundation

Authenticated subscriber/service APIs and audited Hotspot voucher associations are
available. See [subscriber operations](docs/subscribers.md) for request examples and
migration notes. Existing anonymous purchases remain supported; no historical
ownership is inferred from payment phone numbers. Service records remain DRAFT;
this release does not activate PPPoE or introduce RADIUS authorization.


## NAS and PPPoE provisioning

Registered NAS inventory and audited local RouterOS PPPoE activation/suspension are
available through admin APIs. [The PPPoE operator guide](docs/pppoe-provisioning.md)
covers router prerequisites, configuration, activation and failure recovery. The
existing reconciliation worker consumes the new durable service jobs. This is local
PPP authentication; centralized RADIUS and accounting remain future work. The new
NAS client requires trusted HTTPS certificates and never returns stored passwords.


## Opt-in FreeRADIUS and session accounting

PPPoE service configs may now select auth_mode=RADIUS, with explicit NAS source-IP
binding. The private HTTP bridge supplies authorization policy to FreeRADIUS and
stores accounting events/session history. LOCAL remains the default. See
[the RADIUS lab and operator guide](docs/radius.md) for environment settings,
FreeRADIUS 3.2 templates, trust boundaries and validation limits. No live RADIUS
server was installed or network configuration changed by this implementation.


## Live integration lab

The PostgreSQL/FreeRADIUS lab has passed actual migrations, PAP/CHAP packets,
accounting deduplication/reordering, transaction rollback and API/database outage
recovery. See [integration results and rerun instructions](docs/integration-lab.md).
Run `npm run test:integration:wsl` after installing the documented Ubuntu lab tooling.
MikroTik hardware and live payment gateway behavior remain unverified.


## RADIUS concurrency and stale recovery

Centralized RADIUS admission now reserves capacity after successful PAP/CHAP
verification, with a default per-service limit of one. Class-correlated accounting
consumes reservations without double-counting sessions. Stale accounting records
require audited, operator-confirmed closure. See [the policy and recovery guide](docs/radius-concurrency.md).
This upgrade requires coordinated app/schema AND FreeRADIUS template updates;
older templates fail authorization rather than bypassing admission control.


## NAS reboot accounting recovery

Timestamped RADIUS Accounting-On/Off events now recover older sessions/reservations
atomically and maintain a monotonic NAS boundary. Missing/untrustworthy timestamps
are retained for review. Class cookies separate reused NAS session IDs across logins.
See [reboot recovery and upgrade notes](docs/radius-reboot-recovery.md). These are
accounting-event tests; real MikroTik reboot behavior remains unverified.


## Issued subscriber invoices

Admin APIs now issue immutable KES service invoices with exact minor-unit arithmetic,
explicit tax basis points, idempotent requests, overlapping-period protection and
atomic auditing. See [invoice operations](docs/invoicing.md). Recurring issuance and
dunning notices are driven by the service billing pass described in
[subscriber renewal](docs/subscriber-renewal.md).


## Invoice payment allocation

Audited cash receipts and eligible unvouchered SUCCESS transaction associations now
fund immutable invoice allocations. Partial/paid balances are computed from the
ledger, with concurrent receipt and invoice limits and idempotent retries.
Existing voucher-backed payments cannot be allocated again. See
[payment allocation operations](docs/payment-allocation.md). Automatic collection
through subscriber-initiated STK and PayBill is available. A mis-posted receipt
or allocation is corrected with an audited compensating reversal; the original
row is never edited.


## Administrator portal

Open [the admin workspace](http://127.0.0.1:4000/admin/) and sign in with the
configured administrator credentials. It includes subscriber/service creation,
plans, invoices, receipts and allocation, plus payment/network/exception views.
Subscribers, services, plans, routers, gateways, billing policies, PPPoE
configuration and CPE inventory can be edited, archived or removed with an
audited reason and typed confirmation; invoices, receipts, allocations and
audit entries stay immutable. No separate frontend server is required. See
[portal operations](docs/admin-portal.md) for session behavior, result limits and
workflows still available only through APIs, and [record management](docs/record-management.md)
for archive-versus-delete rules and the full endpoint list.


## Multi-ISP platform and accounts

A separate [software owner portal](http://127.0.0.1:4000/platform/) now onboards
ISP tenants and database-backed administrator accounts. ISP administrators use
[their portal](http://127.0.0.1:4000/admin/) with schema-isolated business data.
See [multi-ISP migration and operations](docs/multi-isp.md) before enabling leases,
updating callbacks/RADIUS modules or deploying multiple instances. Local account
migration is enabled; existing records are retained under Existing ISP (default).


## Public comparison pages

`/vs/` is a hub for five dated, sourced comparisons: Splynx, Sonar, Powercode,
MikroTik User Manager and VISP. Each page states what the competitor publishes,
marks undocumented capabilities as "not listed" rather than "does not support",
lists its sources and access date, and offers the walkthrough contacts. WebCom
pricing is never published as a rate; it is described as quoted per deployment
and set in the platform console.

The pages are static HTML under `public/vs/`, served by the same Express
process. Canonical and Open Graph URLs use `https://webcom.website`. Research
notes and each page's "claims to avoid" list live in `docs/research/`. The
social image is `public/brand/webcom-og.png`, rendered at 1200x630 from
`public/brand/webcom-og.svg`. Content, metadata and banned-claim coverage:
`tests/comparisonPages.test.js`.


## Choose administrator credentials

With the server running, run `npm run setup:owner` and open the private link it
prints. Choose your own owner username/password in the setup form. Then onboard
ISPs from /platform/ and share their one-time invitations: each ISP admin chooses
their own credentials. No production admin username/password is hardcoded or
required in .env in multi-ISP mode. See docs/multi-isp.md for invitation expiry,
recovery and local setup requirements.
#   I S P - B i l l i n g  
 