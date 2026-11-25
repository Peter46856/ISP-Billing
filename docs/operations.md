# Operations runbook

Day-two operations for a production hotspot-billing deployment: schema
migrations, database backups and restore drills, data retention, Prometheus
metrics, and worker process topology.

Companion documents: [`production-security.md`](production-security.md) for
secret rotation and pre-flight controls, [`reconciliation.md`](reconciliation.md)
for payment recovery, [`go-live-checklist.md`](go-live-checklist.md) for the
step-by-step go-live procedure, and [`multi-isp.md`](multi-isp.md) for tenant
operations.

---

## 0. Go-live preflight

Run this on the staging or production host, with the same `.env` the app will
use, before pointing traffic at it and again after every deploy that changes
infrastructure:

```bash
npm run preflight                 # human-readable report
npm run preflight -- --json       # machine-readable (CI/automation)
npm run preflight -- --strict     # warnings also exit non-zero
```

The command is **read-only against the database**. The only filesystem write is
a probe file created and deleted inside `BACKUP_DIR` to prove it is writable.

| Check | Passes when | Action when it warns or fails |
|---|---|---|
| environment | `NODE_ENV` is reported | — |
| database | `SELECT 1` succeeds; server version printed | Fix connectivity/credentials, then re-run |
| migrations | Every schema's ledger matches the migration files | `npm run db:migrate -- --dry-run`, then apply |
| pg tooling | `pg_dump` + `pg_restore` work (native or WSL) | Install `postgresql-client`; backups need both |
| backup directory | `BACKUP_DIR` is writable | Fix permissions or set `BACKUP_DIR` |
| off-box backups | `BACKUP_UPLOAD_COMMAND` is set | Configure rclone/S3/scp — local-only is not a backup |
| ops token | `OPS_HEALTH_TOKEN` is set and ≥32 chars | Generate one; otherwise `/metrics` and `/health/attention` return 404 |
| trusted IPs | `MPESA_TRUSTED_IPS` / `MPESA_C2B_TRUSTED_IPS` are non-empty and valid | Populate Safaricom's published ranges; empty means callbacks are rejected 503 in production |
| M-Pesa environment | `MPESA_ENVIRONMENT` matches `EXPECTED_MPESA_ENVIRONMENT` (or `NODE_ENV` when unset) | A mismatch is a failure when explicitly declared; otherwise it is warned |
| M-Pesa callback | URL is set (and `https://` in production) | Safaricom requires a public HTTPS callback |
| voucher key | `VOUCHER_ENCRYPTION_KEY` is 64 hex characters | Rotate with `scripts/rotate-encryption-key.js`, never by editing `.env` directly |
| HTTP timeouts | headers < request, keep-alive ≥ headers, grace > 0 | Adjust the `HTTP_*`/`SHUTDOWN_GRACE_MS` values |
| worker topology | `RUN_WORKERS_EMBEDDED` selects one mode | Match it to the units/containers actually running |

Exit codes: `0` ready, `1` failures (or warnings with `--strict`), `2` the
environment is too incomplete to load `config/env.js`. A migration that was
edited after it was applied is reported as a **failure**, not a warning.

### Staging drills

Preflight proves configuration; drills prove behaviour. Run these once on
staging before the first real go-live:

1. **Migration drill** — `npm run db:migrate -- --dry-run` lists nothing
   unexpected, then `npm run db:migrate` is a no-op on an up-to-date database.
2. **Backup/restore drill** — follow section 2 to dump, verify the checksum,
   restore into a scratch database, and check the ledger.
3. **Metrics drill** — `curl -H "Authorization: Bearer $OPS_HEALTH_TOKEN"
   https://staging.example.com/metrics` returns series, and Prometheus can
   scrape the same URL inside the network.
4. **Worker drill** — start exactly one topology and confirm each worker logs
   its first pass once (not twice). Restart the app and confirm no duplicate
   retention/notification runs.
5. **Shutdown drill** — send `SIGTERM` during a slow request; the request
   completes, then the process exits 0 within `SHUTDOWN_GRACE_MS`.

---

## 1. Schema migrations

### How it works

`db/schema.sql` and `db/platform.sql` remain the idempotent baseline. They run
on every `initializeDatabase()` call and on every tenant creation, so a brand
new install (or a tenant created later) always gets the original tables.

Every schema change made **after** that baseline belongs in a numbered,
forward-only migration file:

| Location | Applies to | Ledger |
|---|---|---|
| `db/migrations/tenant/NNNN_name.sql` | `public` and each `isp_<uuid>` tenant schema | `<schema>.schema_migrations` |
| `db/migrations/platform/NNNN_name.sql` | `platform` registry schema | `platform.schema_migrations` |

Migration files run in filename order, once per schema. Each file's SHA-256
checksum (CRLF/BOM normalized) is recorded in the ledger. If a file is edited
after it was applied, startup aborts instead of silently re-running it — add a
new numbered file that corrects the previous one.

Migration execution happens inside the caller's transaction and under the
`hotspot-schema-migration` advisory lock, so concurrent app starts cannot race.

### Authoring a migration

1. Pick the next number: `db/migrations/tenant/0001_add_service_flag.sql`.
2. Prefer idempotent statements (`ADD COLUMN IF NOT EXISTS`,
   `CREATE INDEX IF NOT EXISTS`) so a partially upgraded install is safe.
3. Write both the `UP` change and any required backfill in the same file.
4. Never edit an applied migration. Add `0002_fix_...sql` instead.

Migration directories contain only `README.md` until you add real files; the
runner ignores anything that does not match `NNNN_name.sql`.

### Applying migrations

At startup, the app applies the baseline and then any pending migrations.
For deploys where you want to separate schema changes from code rollout:

```bash
# List what would run; nothing is committed (the dry-run rolls back).
npm run db:migrate -- --dry-run

# Apply pending tenant, platform and per-tenant migrations in one transaction.
npm run db:migrate

# Then deploy/restart the app.
```

Recommended deploy order for additive changes:

1. Take a backup (`npm run db:backup`).
2. Run `npm run db:migrate -- --dry-run`.
3. Run `npm run db:migrate`.
4. Deploy the new code and restart the app/workers.

There is no automatic down-migration. To undo a change, write a new forward
migration (for example, dropping the column you added).

---

## 2. Backups and restore drills

### Creating a backup

```bash
npm run db:backup                  # -> ./backups/hotspot_billing-YYYYMMDD-HHMMSS.dump
npm run db:backup -- D:\backups\manual.dump
npm run db:backup -- D:\backups\   # directory -> timestamped filename inside
```

The script (`scripts/backup-database.js`):

1. Runs `pg_dump -Fc` (custom-format, compressed).
2. Verifies the dump is readable with `pg_restore -l`.
3. Writes a `<dump>.sha256` sidecar.
4. Runs the optional `BACKUP_UPLOAD_COMMAND` off-box copy.
5. Prunes `hotspot_billing-*.dump` files older than `BACKUP_RETENTION_DAYS`.

Environment:

| Variable | Default | Meaning |
|---|---|---|
| `BACKUP_DIR` | `./backups` | Directory for the default filename |
| `BACKUP_RETENTION_DAYS` | `14` | Delete dumps older than this; `0` disables pruning |
| `BACKUP_UPLOAD_COMMAND` | empty | Shell command; `{file}` is replaced with the dump path |

Off-box examples:

```bash
# Copy the dump only (sidecar stays local):
BACKUP_UPLOAD_COMMAND=rclone copy "{file}" remote:hotspot-backups
BACKUP_UPLOAD_COMMAND=aws s3 cp "{file}" s3://my-bucket/hotspot/
# Copy both the dump and its checksum in one command:
BACKUP_UPLOAD_COMMAND=scp "{file}" "{sha256}" backup@host:/srv/hotspot-backups/
```

`{sha256}` is optional; when present it expands to the sidecar path.

A backup that exists only on the billing machine is not a backup. Configure an
off-box target, or at minimum copy the dump to another host on a schedule.

Postgres client tools (`pg_dump`, `pg_restore`) must be installed. On Windows
the script falls back to `wsl -d Ubuntu -- pg_dump` / `pg_restore` when the
native tools are missing. If `pg_restore` is unavailable the dump is kept but
read-back verification is skipped with a warning.

### Scheduled backups (systemd)

Bundled units:

- `deploy/systemd/hotspot-billing-backup.service` — one-shot dump.
- `deploy/systemd/hotspot-billing-backup.timer` — daily at 02:00 with up to
  5 minutes of random delay, `Persistent=true` (runs after downtime).

```bash
sudo cp deploy/systemd/hotspot-billing-backup.* /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now hotspot-billing-backup.timer
systemctl list-timers hotspot-billing-backup.timer
journalctl -u hotspot-billing-backup -n 50
```

The unit passes `/var/lib/hotspot-billing/backups/` explicitly (and uses
`StateDirectory=hotspot-billing`), so the location is stable even if `.env`
sets a different `BACKUP_DIR`.

Docker Compose deployments: the image includes `postgresql-client`, and the
`app` service mounts the named `backups` volume at `/app/backups`. Run backups
from the host on a schedule:

```bash
docker compose exec -T app npm run db:backup -- /app/backups/
# then copy /app/backups off-box, e.g. with docker compose cp or rclone
```

Copy the dump out of the volume (or configure `BACKUP_UPLOAD_COMMAND`) before
considering it a backup.

### Restore drill

Do this at least monthly and after any migration-heavy release. Restore into a
**scratch database**, never over the live one.

```bash
# 1. Pick the newest dump and verify its checksum.
cd /var/lib/hotspot-billing/backups
ls -lt hotspot_billing-*.dump | head
sha256sum -c hotspot_billing-20260101-020015.dump.sha256

# 2. Confirm the archive contains the expected schemas.
pg_restore -l hotspot_billing-20260101-020015.dump | grep ' SCHEMA '

# 3. Restore into a throwaway database.
createdb -h 127.0.0.1 -U postgres hotspot_restore_test
pg_restore -h 127.0.0.1 -U postgres -d hotspot_restore_test \
  --no-owner --role=hotspot_admin hotspot_billing-20260101-020015.dump

# 4. Check the migration ledger and a couple of row counts.
psql -h 127.0.0.1 -U postgres -d hotspot_restore_test \
  -c "SELECT * FROM schema_migrations ORDER BY version;" \
  -c "SELECT count(*) FROM hotspot_users;" \
  -c "SELECT count(*) FROM platform.tenants;"

# 5. Clean up.
dropdb -h 127.0.0.1 -U postgres hotspot_restore_test
```

If the drill fails, treat the backup as broken and fix it before the next
release. A dump that `pg_restore -l` can read can still fail on data restore,
which is why the scratch-database step matters.

During an actual disaster recovery: stop the app and workers, restore into a
fresh database, run `npm run db:migrate -- --dry-run`, start the app, then
confirm `/health`, a voucher purchase in the portal, and one callback.

---

## 3. Data retention

`workers/retentionWorker.js` deletes **terminal** rows only. Anything pending,
queued, processing, retrying or under review is never touched. A window of `0`
disables that delete entirely.

| Data | Default window | Deleted statuses |
|---|---|---|
| `payment_events` (tenant) | 30 days | `PROCESSED`, `DISMISSED` |
| `payment_status_checks` | 30 days | `OBSERVED`, `ERROR` |
| `service_network_jobs` | 14 days | `SUCCESS`, `FAILED` |
| `provisioning_queue` | 14 days | `SUCCESS`, `FAILED_PERMANENTLY` |
| `platform.payment_events` | 30 days | `PROCESSED` (never `REVIEW`) |
| `platform.notification_outbox` | 90 days | `SENT`, `FAILED`, `SKIPPED` |
| `platform.acs_actions` | 90 days | `COMPLETED`, `FAILED` |
| `admin_audit_log` / `platform.audit_log` | **forever** | by age only when configured |

Payment events in `REVIEW` and provisioning rows still retrying are operator
work items, not terminal data, so they are never deleted regardless of the
window. Resolve or dismiss them first (see `docs/reconciliation.md`).

Configuration (`.env`):

```bash
RETENTION_INTERVAL_MS=3600000      # run hourly
RETENTION_BATCH_SIZE=5000          # rows per table per pass
RETENTION_PAYMENT_EVENT_DAYS=30
RETENTION_STATUS_CHECK_DAYS=30
RETENTION_SERVICE_JOB_DAYS=14
RETENTION_NOTIFICATION_DAYS=90
RETENTION_ACS_ACTION_DAYS=90
RETENTION_TRAFFIC_LOG_DAYS=90      # storage-only accounting samples
```

Audit logs have no window: they are immutable and never deleted.

Each tenant schema and the platform schema are purged in their own
transaction. One failing schema is logged and does not stop the others. The
worker logs deleted row counts at `info` level when anything is removed.

Before shortening a window, check what you would lose:

```sql
SELECT status, count(*), min(created_at)
FROM payment_events
GROUP BY status
ORDER BY status;
```

Traffic logs are mirrored RADIUS accounting samples kept for investigation and
capacity planning only. They are never rated and cannot affect a balance, so a
bounded retention window is safe. No invoice, receipt, allocation, reversal,
credit note, expense or audit row is ever a retention target. See
[`docs/entity-parity.md`](entity-parity.md) for the full immutability model.

---

## 4. Metrics and alerting

### Endpoint

`GET /metrics` returns Prometheus text exposition (version 0.0.4). It is
protected by `OPS_HEALTH_TOKEN`, accepted as either:

```
Authorization: Bearer <token>
x-ops-token: <token>
```

If `OPS_HEALTH_TOKEN` is empty the route returns **404**, exactly like
`/health/attention`, so the endpoint is never accidentally public. Generate a
token with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

The scrape itself is excluded from HTTP metrics to avoid self-noise. Queue and
database gauges are sampled at scrape time; if a tenant or the platform schema
is unreachable, that series reports `-1` instead of failing the whole scrape.

### Prometheus scrape config

```yaml
scrape_configs:
  - job_name: hotspot-billing
    scheme: https
    metrics_path: /metrics
    bearer_token: <OPS_HEALTH_TOKEN>
    static_configs:
      - targets: ['billing.example.com']
```

If the app is only reachable on the private interface, scrape it from inside
the network or through the reverse proxy, and keep `/metrics` off the public
internet.

### Series

- `hotspot_http_requests_total{method,route,status}` — request counter. Routes
  are normalized (`:id`, `:n`), capped at 200 series, and overflow goes to
  `route="other"`.
- `hotspot_http_request_duration_ms{method,route,le}` — histogram in
  milliseconds, plus `_sum` and `_count`.
- `hotspot_process_uptime_seconds`, `hotspot_process_resident_memory_bytes`,
  `hotspot_process_heap_used_bytes`, `hotspot_nodejs_version_info`.
- `hotspot_database_healthy` — `1`/`0`.
- `hotspot_database_latency_ms` — probe latency.
- `hotspot_platform_payment_events_pending`,
  `hotspot_platform_notifications_queued`.
- `hotspot_tenant_payment_events_pending{schema}`,
  `hotspot_tenant_provisioning_pending{schema}`,
  `hotspot_tenant_service_jobs_pending{schema}`.

### Suggested alerts

```yaml
groups:
  - name: hotspot-billing
    rules:
      - alert: DatabaseUnhealthy
        expr: hotspot_database_healthy == 0
        for: 2m
        labels: { severity: critical }

      - alert: PaymentCallbackBacklog
        expr: hotspot_platform_payment_events_pending > 10
        for: 15m
        labels: { severity: warning }

      - alert: NotificationBacklog
        expr: hotspot_platform_notifications_queued > 100
        for: 30m
        labels: { severity: warning }

      - alert: ProvisioningBacklog
        expr: hotspot_tenant_provisioning_pending > 0
        for: 10m
        labels: { severity: warning }

      - alert: ServerErrors
        expr: |
          sum(rate(hotspot_http_requests_total{status=~"5.."}[5m]))
            /
          sum(rate(hotspot_http_requests_total[5m])) > 0.02
        for: 10m
        labels: { severity: warning }

      - alert: SlowRequests
        expr: |
          histogram_quantile(0.95,
            sum(rate(hotspot_http_request_duration_ms_bucket[5m])) by (le)
          ) > 1000
        for: 10m
        labels: { severity: warning }
```

`GET /health/attention` remains the fast human/uptime check: it returns `503`
with a JSON report when something needs an operator (stuck payments, queue
failure, an unmatched PayBill confirmation older than
`PAYBILL_REVIEW_STALE_MINUTES`, etc.). The PayBill field `paybillReviewStale`
counts review rows past that age; it is not a substitute for reconciling the
provider statement. Point external uptime monitors at `/health`, and your alerting
stack at `/metrics`.

---

## 5. Worker topology

The app runs these background passes:

| Worker | What it does |
|---|---|
| payment event worker | Processes inbound payment callbacks |
| expiry worker | Expires vouchers and ends sessions |
| reconciliation worker | Retries provisioning jobs, service billing, RADIUS/network reconciliation |
| platform billing worker | Platform invoices, collection, dunning |
| notification worker | Sends queued email/SMS notifications |
| WhatsApp worker | Delivers WhatsApp messages |
| retention worker | Purges terminal rows per section 3 |

Service-network jobs are driven from the reconciliation worker. There is no
separate service-network process; do not add one.

### Pick exactly one topology

**Embedded (default).** `RUN_WORKERS_EMBEDDED=true` — one Node process runs
the web server and every worker. Appropriate for a small single-box install.
An internal interval is created per worker and cleared on graceful shutdown.

**Separate processes.** `RUN_WORKERS_EMBEDDED=false` — the web process runs
only HTTP; workers run as their own units. Required when you scale the web
tier, want independent restarts, or run retention/backups on a schedule.

Never run both. Starting the app with workers embedded **and** enabling the
separate units causes duplicate passes (two expiry sweeps, two notification
sends, two retention deletes) and is not supported.

Bundled definitions:

- **Docker Compose** — `app` has `RUN_WORKERS_EMBEDDED: "false"` and dedicated
  `payment-worker`, `expiry-worker`, `reconciliation-worker`,
  `platform-billing-worker`, `notification-worker`, `whatsapp-worker`, and
  `retention-worker` services.
- **PM2** — `ecosystem.config.js` sets `RUN_WORKERS_EMBEDDED=false` on the
  `hotspot-billing-app` process and defines the worker apps.
- **systemd** — `deploy/systemd/hotspot-billing.service` plus the per-worker
  units under `deploy/systemd/`. The app unit reads `.env`, so set
  `RUN_WORKERS_EMBEDDED=false` there before enabling the worker units.

### Retention/backups are not the same schedule

The retention worker runs continuously on its interval; backups run from a
timer. If you use `systemd`, enable:

```bash
sudo systemctl enable --now hotspot-billing-retention-worker.service
sudo systemctl enable --now hotspot-billing-backup.timer
```

Run only **one** retention process across the deployment.

---

## 6. Verification checklist after a deploy

```bash
npm run preflight
curl -fsS https://billing.example.com/health
curl -fsS -H "Authorization: Bearer $OPS_HEALTH_TOKEN" \
  https://billing.example.com/health/attention
curl -fsS -H "Authorization: Bearer $OPS_HEALTH_TOKEN" \
  https://billing.example.com/metrics | head
npm run db:migrate -- --dry-run
```

Also confirm:

- Exactly one worker topology is active (`RUN_WORKERS_EMBEDDED` matches the
  units/containers actually running).
- The backup timer is enabled and the newest dump has a `.sha256` sidecar.
- The off-box copy succeeded (check the upload command's own logs).
- Retention logs show no unexpected deletions after a window change.

---

## 7. HTTP runtime hardening

### Request correlation

Every request gets an `X-Request-Id` response header. A caller-supplied value is
kept only when it is 8–100 printable characters from `A-Za-z0-9._:-`; anything
else is replaced with a UUID. The same id appears in the access log and in error
responses, so an operator can go from a browser/API failure to the exact log
line:

```bash
curl -i https://billing.example.com/health
# X-Request-Id: 4f5c1f3a-...
```

Attach the id when escalating an incident. `x-powered-by` is disabled, and
`Authorization`, `Cookie`, `Set-Cookie` and `x-ops-token` are redacted from
logs.

### Error responses

Errors are JSON with a stable `code` and the request id:

| Status | `code` | Cause |
|---|---|---|
| 400 | `INVALID_JSON` | Malformed JSON body |
| 400 | `REQUEST_ABORTED` | Client disconnected mid-request |
| 404 | `NOT_FOUND` | No route matched |
| 413 | `PAYLOAD_TOO_LARGE` | Body exceeded the parser limit |
| 415 | `UNSUPPORTED_ENCODING` | Unsupported charset/encoding |
| 500 | `INTERNAL_ERROR` | Unexpected failure — details are logged, never returned |

Body-parser failures no longer surface as 500s. Unexpected errors log the
request id and a generic message is returned, so internals do not leak.

### Timeouts and graceful shutdown

| Variable | Default | Purpose |
|---|---|---|
| `HTTP_REQUEST_TIMEOUT_MS` | `30000` | Maximum time to receive a full request; `0` disables |
| `HTTP_HEADERS_TIMEOUT_MS` | `15000` | Slowloris protection; must be below the request timeout |
| `HTTP_KEEP_ALIVE_TIMEOUT_MS` | `65000` | Idle keep-alive socket lifetime |
| `SHUTDOWN_GRACE_MS` | `12000` | In-flight request grace period during shutdown |

Keep `HTTP_KEEP_ALIVE_TIMEOUT_MS` slightly above your proxy's idle timeout
(Nginx defaults to 60s) so the proxy, not the origin, closes idle connections.
If a request exceeds the request timeout the client sees a reset/`504` from the
proxy; raise the value only for genuinely long endpoints.

On `SIGTERM`/`SIGINT` the process:

1. Ignores repeated signals (no double shutdown).
2. Clears every embedded worker interval so no new pass starts.
3. Stops accepting connections and closes idle keep-alive sockets.
4. Lets in-flight requests finish for up to `SHUTDOWN_GRACE_MS`.
5. Closes the database pool and exits `0`; if the grace period expires it
   force-closes sockets and exits `1` so the supervisor restarts it.

Give the supervisor a stop timeout longer than the grace period (for example
systemd `TimeoutStopSec=20` for a 12s grace) so a slow drain is not escalated to
`SIGKILL` first.
