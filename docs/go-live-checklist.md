# Go-live checklist

Executable procedure for the six items still open after the production-readiness
pass: environment intent, off-box backups, M-Pesa trusted IPs, leaked-secret
rotation, staging drills, and the first CI run.

Companion documents: [`operations.md`](operations.md) (day-two runbook),
[`production-security.md`](production-security.md) (controls and secret
inventory), [`reconciliation.md`](reconciliation.md) (payment recovery).

Use this document on **staging first**, then repeat the production-specific
steps on the production host. Record the result of every step in the evidence
log at the end. Do not run restore or shutdown drills against production.

Recommended order (CI can run in parallel at any point):

1. Decide staging vs production and fix the M-Pesa environment intent.
2. Confirm off-box backups work — this is the safety net for rotation.
3. Populate the M-Pesa/C2B trusted IP ranges.
4. Rotate every leaked secret, including `VOUCHER_ENCRYPTION_KEY`.
5. Run the five staging drills and capture evidence.
6. Get the first green CI run and enable branch protection.
7. Cut over production and watch it.

---

## 1. Fix the environment intent

The app must keep `NODE_ENV=production` on both staging and production so that
fail-closed behaviour stays on: strong-secret checks, empty-M-Pesa-allowlist
rejection, and fail-closed C2B handling. Only the payment target changes.

| Variable | Staging | Production |
|---|---|---|
| `NODE_ENV` | `production` | `production` |
| `MPESA_ENVIRONMENT` | `sandbox` | `production` |
| `EXPECTED_MPESA_ENVIRONMENT` | `sandbox` | empty (defaults to production) |
| `MPESA_CALLBACK_URL` | staging HTTPS URL | public production HTTPS URL |
| `TRUST_PROXY` | `true` only behind a proxy that overwrites `X-Forwarded-For` | same rule |
| `DB_*` | staging database | production database |
| `BACKUP_UPLOAD_COMMAND` | staging bucket/path | production bucket/path |

`EXPECTED_MPESA_ENVIRONMENT` is an explicit intent check. Preflight compares it
with `MPESA_ENVIRONMENT`: a match passes, a mismatch is a **failure**. Without
it, production + sandbox is a warning so a staging box can still be recognised.

```bash
grep -E '^(NODE_ENV|MPESA_ENVIRONMENT|EXPECTED_MPESA_ENVIRONMENT)=' .env
npm run preflight
```

Acceptance:

- `M-Pesa environment` is `PASS`.
- A real production host never shows the sandbox warning.
- A staging host sets `EXPECTED_MPESA_ENVIRONMENT=sandbox` and passes
  `npm run preflight -- --strict` once the other steps are done.

Never expose a `NODE_ENV=development` instance publicly: outside production the
empty M-Pesa allowlist fails **open** by design, for local development only.

---

## 2. Off-box backups

A dump that exists only on the billing machine is not a backup. Do this before
rotating secrets.

### 2.1 Take a known-good local backup

```bash
npm run db:backup
ls -lh backups/hotspot_billing-*.dump*
sha256sum backups/hotspot_billing-<stamp>.dump
cat backups/hotspot_billing-<stamp>.dump.sha256
```

The script already verifies the archive with `pg_restore -l` before writing the
sidecar. Keep this dump until the whole rotation is finished.

### 2.2 Pick an off-box target

Any command that copies `{file}` and `{sha256}` works. Examples:

```bash
# rclone (S3, Backblaze B2, Google Drive, SFTP...)
BACKUP_UPLOAD_COMMAND=rclone copy "{file}" remote:hotspot-backups && rclone copy "{sha256}" remote:hotspot-backups

# AWS S3
BACKUP_UPLOAD_COMMAND=aws s3 cp "{file}" s3://my-bucket/hotspot/ && aws s3 cp "{sha256}" s3://my-bucket/hotspot/

# Another host over SSH
BACKUP_UPLOAD_COMMAND=scp "{file}" "{sha256}" backup@backup-host:/srv/hotspot-backups/
```

Use a dedicated least-privilege credential for the backup target and keep it in
the tool's own config, not inline in `.env` (the command is visible in process
listings).

### 2.3 Prove the upload and restore from it

```bash
# Run the real scheduled path once.
npm run db:backup

# Confirm the object exists remotely (adapt to your tool).
rclone ls remote:hotspot-backups | tail
# or: aws s3 ls s3://my-bucket/hotspot/ | tail
```

Then download the **remote** copy, verify it, and restore into a scratch DB:

```bash
mkdir -p /tmp/restore-drill && cd /tmp/restore-drill
rclone copy remote:hotspot-backups/hotspot_billing-<stamp>.dump .
rclone copy remote:hotspot-backups/hotspot_billing-<stamp>.dump.sha256 .
sha256sum -c hotspot_billing-<stamp>.dump.sha256
createdb -h 127.0.0.1 -U postgres hotspot_restore_drill
pg_restore -h 127.0.0.1 -U postgres -d hotspot_restore_drill \
  --no-owner --role=hotspot_admin hotspot_billing-<stamp>.dump
psql -h 127.0.0.1 -U postgres -d hotspot_restore_drill \
  -c "SELECT count(*) FROM schema_migrations;" \
  -c "SELECT count(*) FROM platform.tenants;"
dropdb -h 127.0.0.1 -U postgres hotspot_restore_drill
```

### 2.4 Schedule and alert

- systemd: enable `hotspot-billing-backup.timer` (daily 02:00, persistent).
- Docker/Cron: call `docker compose exec -T app npm run db:backup` from the host.
- Add a remote lifecycle policy (for example keep daily 30 days, monthly 12
  months) and enable versioning/object lock if the provider supports it.
- Alert when the newest off-box object is older than 26 hours, and when the
  backup unit exits non-zero.

Acceptance:

- `npm run preflight` reports `off-box backups` as `PASS`.
- A remote dump restores successfully into a scratch database.
- The timer/cron is enabled and the first scheduled run is visible in logs.

---

## 3. M-Pesa and C2B trusted IP ranges

Network allowlisting at the proxy/firewall is the primary control; this list is
defense-in-depth so a bypassed proxy still cannot settle a forged callback.

### 3.1 Obtain the current ranges

Get the current outbound ranges from Safaricom (Daraja portal, integration
guide, or your account manager) and note the date and source. Do not copy an
old blog list: Safaricom changes these ranges.

### 3.2 Configure the app

```bash
MPESA_TRUSTED_IPS=196.201.214.200,196.201.214.201,196.201.214.0/24
MPESA_C2B_TRUSTED_IPS=196.201.214.200,196.201.214.201,196.201.214.0/24
```

- Comma-separated; exact IPs and CIDR blocks are preferred. Legacy dotted
  prefixes (`196.201.`) are accepted for old installs but should be migrated.
- `MPESA_C2B_TRUSTED_IPS` covers confirmation/validation callbacks that credit
  money. An empty list is rejected with `503`.
- Add the same ranges to the firewall / Cloudflare WAF / reverse-proxy allowlist.

### 3.3 Make sure the app sees the real client IP

The allowlist compares against `req.ip`.

- Directly exposed (no proxy): leave `TRUST_PROXY=false`.
- Behind Nginx/Cloudflare Tunnel: set `TRUST_PROXY=true` **only** if the proxy
  overwrites `X-Forwarded-For`; otherwise clients can spoof it.
- Verify with a real callback and check the logged `clientIp`.

### 3.4 Validate

```bash
npm run preflight
# Both lists must be PASS with no malformed entries.

# Unit-level sanity: first configured entry is accepted, a documentation
# address is rejected.
node -e "
const { isIpAllowed, normalizeIp } = require('./middleware/verifyMpesaSource');
const c = require('./config/env');
const first = normalizeIp(c.mpesaTrustedIps[0].split('/')[0]);
console.log('entries', c.mpesaTrustedIps.length);
console.log('first allowed', isIpAllowed(first, c.mpesaTrustedIps));
console.log('unrelated blocked', isIpAllowed('203.0.113.10', c.mpesaTrustedIps) === false);
"
```

Then trigger a sandbox callback against staging: the request returns `200` and
the payment settles. From a non-allowlisted host the same endpoint returns
`403` (or `503` if the list is empty in production).

Acceptance:

- Preflight `MPESA_TRUSTED_IPS` and `MPESA_C2B_TRUSTED_IPS` both `PASS`.
- Proxy/firewall allowlist updated.
- Sandbox callback accepted; unrelated source rejected.
- Range source and date recorded in the evidence log.

---

## 4. Rotate every leaked secret

The `.env` on this machine contains values that must be treated as compromised:
database password, MikroTik credentials, M-Pesa/aggregator keys, and
`VOUCHER_ENCRYPTION_KEY`. Rotate all of them; do not reuse one new value across
systems.

### 4.1 Inventory

| Secret | Rotate where | Also update |
|---|---|---|
| `DB_PASSWORD` | PostgreSQL role (`ALTER ROLE ... PASSWORD`) | `.env`, any DB tooling |
| `MIKROTIK_PASSWORD` | RouterOS user | `.env`, provisioning service |
| `MPESA_CONSUMER_KEY` / `CONSUMER_SECRET` / `PASSKEY` | Safaricom Daraja portal | `.env`, callback test |
| `AGGREGATOR_API_KEY` / `WEBHOOK_SECRET` | aggregator console | `.env`, webhook sender |
| `JWT_SECRET` | generate locally | `.env` (invalidates all sessions) |
| `OPS_HEALTH_TOKEN` | generate locally | `.env`, Prometheus scrape config |
| `ADMIN_PASSWORD_HASH` | bcrypt hash of a new password | `.env` |
| `VOUCHER_ENCRYPTION_KEY` | `scripts/rotate-encryption-key.js` | `.env`, then restart |
| `RADIUS_BRIDGE_TOKEN` | generate locally | `.env`, FreeRADIUS bridge config |

Generate strong values with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### 4.2 Preconditions

- A verified database backup exists, and the off-box copy is confirmed
  (section 2).
- Maintenance window announced; portal/payment traffic drained or paused.
- One app instance only; embedded workers and separate worker units are
  **stopped**, because they would write ciphertext with the old key mid-rotation.
- You can restore the backup and the old `.env` if anything fails.

### 4.3 Rotate credentials (except the voucher key)

1. Create the new credential at the provider (DB role, RouterOS user, Daraja
   app, aggregator, Prometheus token).
2. Update the production `.env` / secret manager.
3. Restart the app and workers.
4. Test that specific integration before moving on:
   - DB: `npm run preflight` database check.
   - Router: admin provisioning of a test voucher.
   - M-Pesa: sandbox STK push and callback.
   - Aggregator: signed test webhook.
   - JWT: admin re-login works and old sessions are rejected.
   - OPS token: `/metrics` with the new token; Prometheus target `UP`.
5. Revoke the old credential at the provider only after the new one is proven.

`ADMIN_PASSWORD_HASH` can be regenerated without shell history:

```bash
read -r -s -p "New admin password: " PW; echo
node -e "require('bcrypt').hash(process.argv[1], 12).then(console.log)" "$PW"
unset PW
```

### 4.4 Rotate `VOUCHER_ENCRYPTION_KEY`

This is a data migration, not an `.env` edit. The script re-encrypts voucher
passwords, router passwords, service passwords, gateway credentials, WhatsApp
tokens and ACS passwords across `public`, every tenant schema, and `platform`.

Stop the app and all workers first:

```bash
# systemd (external worker topology)
sudo systemctl stop hotspot-billing hotspot-billing-*-worker.service
# or Docker Compose
docker compose stop app payment-worker expiry-worker reconciliation-worker \
  platform-billing-worker notification-worker whatsapp-worker retention-worker
# or PM2
pm2 stop all
```

Then run the rotation (Linux):

```bash
set -a; . ./.env; set +a
export OLD_VOUCHER_ENCRYPTION_KEY="$VOUCHER_ENCRYPTION_KEY"
export NEW_VOUCHER_ENCRYPTION_KEY="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"

node scripts/rotate-encryption-key.js --dry-run
node scripts/rotate-encryption-key.js
```

PowerShell (Windows host):

```powershell
$env:OLD_VOUCHER_ENCRYPTION_KEY = (Get-Content .env |
  Where-Object { $_ -match '^VOUCHER_ENCRYPTION_KEY=' }) -replace '^[^=]+=', ''
$env:NEW_VOUCHER_ENCRYPTION_KEY = node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

node scripts/rotate-encryption-key.js --dry-run
node scripts/rotate-encryption-key.js
```

After a successful run:

1. Put the **new** key in `.env` as `VOUCHER_ENCRYPTION_KEY` (use an editor or
   secret manager, not a command that leaves it in shell history).
2. Remove `OLD_*` / `NEW_*` from the environment.
3. Start the app and workers.
4. Verify: open a voucher's one-time portal disclosure, provision a test
   voucher on the router, and check gateway credentials in the admin UI.
5. Watch logs for `Unsupported state or unable to authenticate data` (a decrypt
   failure) for at least one payment cycle.

The script is safe to re-run: values already encrypted with the new key are
detected and skipped. If it aborts, the affected schema rolled back; restore the
backup and the old key, fix the cause, and start over.

### 4.5 Clean up and prove the leak is closed

```bash
# Must print nothing: .env was never committed.
git log --all --oneline -- .env .env.backup-*

# Delete local copies that still contain the old values.
rm -f .env.backup-* .env.old
```

Also revoke old provider credentials, remove them from CI secrets, and clear
shell history entries that contain generated values. Rotating is what closes the
exposure; deleting the file alone does not.

### 4.6 Rollback

Stop the app, restore the pre-rotation dump, put the old key back in `.env`,
start the app and verify a voucher disclosure. The restored data is encrypted
with the old key, so both must be restored together.

Acceptance:

- Every secret in the inventory has a new value; old values are revoked.
- `VOUCHER_ENCRYPTION_KEY` is 64 hex chars and differs from the leaked value.
- Voucher disclosure, router provisioning and one gateway credential decrypt
  successfully.
- No `.env` backup files remain and `git log --all -- .env` is empty.

---

## 5. Staging drills

Run these on a staging host with a staging database. Record the output of each
step.

### 5.1 Preflight gate

```bash
npm run preflight -- --strict
```

Acceptance: exit code `0`, zero warnings. Anything left is either fixed or
explicitly accepted and written down in the evidence log.

### 5.2 Migration drill

```bash
npm run db:backup
npm run db:migrate -- --dry-run      # review the pending list
npm run db:migrate                   # apply in one transaction
npm run db:migrate -- --dry-run      # must report 0 pending
```

If the dry run lists a migration you did not expect, stop and review the SQL.
A checksum-drift error means an applied file was edited — write a new migration
instead.

### 5.3 Backup/restore drill

Repeat section 2.3 on staging, including restoring the **off-box** copy. Keep
the dump and checksum as evidence, then clean up the scratch database.

### 5.4 Metrics and alerting drill

```bash
curl -fsS https://staging.example.com/health
curl -fsS -H "Authorization: Bearer $OPS_HEALTH_TOKEN" \
  https://staging.example.com/health/attention
curl -fsS -H "Authorization: Bearer $OPS_HEALTH_TOKEN" \
  https://staging.example.com/metrics | head -40

# Missing/invalid token must be 401.
curl -s -o /dev/null -w '%{http_code}\n' https://staging.example.com/metrics
```

- Confirm `hotspot_database_healthy 1`, HTTP counters, and queue gauges appear.
- Point Prometheus at the same URL with `bearer_token`, reload/restart it, and
  confirm the target is `UP`.
- `promtool check config prometheus.yml` and `promtool check rules alerts.yml`.
- Fire one test alert (for example stop the DB briefly in staging) and confirm
  it reaches the receiver.

Note: with `OPS_HEALTH_TOKEN` empty, `/metrics` and `/health/attention` return
`404` by design. A `404` on a configured deployment means the token is missing.

### 5.5 Worker topology drill

Choose one topology and prove the other is off.

**Embedded** (`RUN_WORKERS_EMBEDDED` unset or `true`):

```bash
systemctl list-units 'hotspot-billing*' --all   # no *-worker.service enabled
journalctl -u hotspot-billing -f                # one pass per interval
```

**External** (`RUN_WORKERS_EMBEDDED=false`):

```bash
grep -E '^RUN_WORKERS_EMBEDDED=' .env
sudo systemctl enable --now hotspot-billing.service hotspot-billing-*-worker.service
systemctl list-units 'hotspot-billing*' --all
# Docker: docker compose ps
# PM2:    pm2 list
```

Acceptance:

- The web process either runs all workers or none — never both.
- Each worker logs one pass per interval; retention logs one delete summary, not
  two.
- Restarting the app does not start a second copy of any worker.
- Exactly one retention worker exists across the deployment.

### 5.6 Shutdown drain drill (Linux staging)

Generate load and stop the service mid-flight:

```bash
sudo systemctl start hotspot-billing

# 200 sequential health requests in the background.
( for i in $(seq 1 200); do
    curl -fsS https://staging.example.com/health >/dev/null || echo "request failed: $i"
  done ) &
LOAD=$!

sleep 2
time sudo systemctl stop hotspot-billing
wait "$LOAD"

systemctl show -p Result -p ExecMainStatus hotspot-billing
journalctl -u hotspot-billing -n 30 | grep -E 'Received SIGTERM|Shutdown complete|Forced shutdown'
```

Acceptance:

- Logs show `Received SIGTERM`, then `Shutdown complete` — not `Forced shutdown`.
- The stop completes within `SHUTDOWN_GRACE_MS` plus supervisor overhead
  (`TimeoutStopSec=20` in the bundled unit).
- No application `5xx` during the drain; connections after close are refused,
  which the load generator may report as failures.
- Exit status is `0`/success.

Windows has no equivalent graceful `SIGTERM`; perform this drill on the Linux
staging host that mirrors production.

### 5.7 Evidence

Record for each drill: command, timestamp, host, result, and the log/dump path.
The go-live is blocked until all five have a recorded pass.

---

## 6. First CI run

### 6.1 Push and watch

```bash
git remote -v
git push -u origin HEAD

gh run list --limit 5
gh run watch
gh run view --log-failed
```

The `CI / test` job must show:

- `npm ci` from the committed lockfile.
- `npm audit --omit=dev --audit-level=moderate` with 0 findings.
- `npm run test:coverage` running **46 suites / 571 tests**, including the 9
  real-Postgres integration tests (they are skipped if `TEST_DATABASE_URL` is
  missing, which would silently weaken CI).
- Coverage thresholds met.
- `npm run lint` clean.
- The `coverage` artifact uploaded.

### 6.2 Protect the branch

In GitHub → Settings → Branches, require the `CI / test` status check before
merging to `master`. Optionally require a pull request and dismiss stale
approvals.

### 6.3 Verify Dependabot

After the first merge, wait for the weekly grouped PRs. Confirm the npm and
GitHub Actions PRs run CI, and that major upgrades remain manual.

### 6.4 Common first-run failures

| Symptom | Fix |
|---|---|
| Integration tests skipped | `TEST_DATABASE_URL` missing from the job env or the Postgres service unhealthy |
| `ECONNREFUSED 127.0.0.1:5432` | Add/inspect the health check; wait for `pg_isready` |
| `pg_dump: not found` | The `postgresql-client` install step failed or was removed |
| `npm ci` fails | `package-lock.json` not committed or out of sync with `package.json` |
| Coverage below threshold | Add tests; never lower the gate without a recorded reason |

Acceptance: the workflow is green on `master`, the required check is enforced,
and a Dependabot PR also goes green.

---

## 7. Production cutover

1. Put the production `.env` in place; set `EXPECTED_MPESA_ENVIRONMENT` empty.
2. `npm run preflight -- --strict` — zero warnings.
3. Confirm the newest off-box backup is less than 26 hours old and restorable.
4. `npm run db:migrate -- --dry-run`, review, then `npm run db:migrate`.
5. Deploy the new code; start the app and exactly one worker topology.
6. Smoke test:
   - `/health` → `200`
   - `/health/attention` with the ops token → `200`
   - `/metrics` with the ops token → series, target `UP`
   - admin login, portal page load
   - one low-value real voucher purchase and callback (if operationally safe)
   - router provisioning and one-time voucher disclosure
7. Watch for 30–60 minutes: 5xx rate, payment backlog, provisioning backlog,
   database latency, backup timer.
8. Record the release commit, migration versions, backup file, and smoke-test
   results.

Rollback: redeploy the previous commit. Additive migrations are safe to leave
in place; if a migration was destructive, restore the pre-deploy dump and the
matching `.env`.

---

## 8. Public comparison pages

`/vs/` makes factual claims about other vendors. Re-check them before launch
and whenever a competitor changes its site.

1. Confirm `https://webcom.website` resolves over HTTPS and reaches this app
   (directly or through a proxy that sets the right Host). Canonical and Open
   Graph tags are absolute on that domain; a different production host means
   editing every page.
2. Open all six pages and audit `/vs/` plus one competitor page. Accessibility,
   Best Practices and SEO should each be 100.
3. Re-read every linked competitor source. If anything changed, update the text
   and the review date; the current facts are dated 15-16 November 2026.
4. Confirm "not listed" has not drifted into "does not support".
   `tests/comparisonPages.test.js` enforces the banned-claim list, but it only
   knows the phrases written into the test.
5. Check both walkthrough channels: `mailto:webcom146@gmail.com` and
   `https://wa.me/254718279984` should open with the prefilled message.
6. Confirm `https://webcom.website/brand/webcom-og.png` returns a 1200x630 PNG
   and that `og:image` previews in at least one social client.
7. If the lockup changes, rebuild the social image from the committed SVG:
   `chrome --headless=new --window-size=1200,630 --screenshot=public/brand/webcom-og.png public/brand/webcom-og.svg`.

Blocked until then: `webcom.website` DNS and TLS, and a decision on whether the
comparison pages are served by the product app or by a separate marketing host.

---

## Appendix A — evidence log

| Step | Date/time | Host | Command/check | Result | Evidence |
|---|---|---|---|---|---|
| Environment intent | 2026-11-14 21:46 EAT | workstation | `npm run preflight` | still 4 warnings: sandbox M-Pesa, empty trusted IPs (x2), no off-box target | preflight output |
| Off-box backup | 2026-11-14 21:45 EAT | workstation | `npm run db:backup` | local dump read-back verified; no off-box copy yet | `backups/hotspot_billing-20261114-214546.dump` + `.sha256` |
| Trusted IPs | | | callback accepted / unrelated 403 | blocked: no Safaricom ranges yet | — |
| DB password rotation | 2026-11-14 21:46 EAT | workstation | `ALTER ROLE` + `npm run preflight` + `npm run test:smoke` | database PASS; smoke 10/10 | — |
| JWT rotation | 2026-11-14 21:46 EAT | workstation | `JWT_SECRET` replaced (96 hex) | prior admin sessions invalidated as expected | — |
| MikroTik rotation | | | test voucher | blocked: no router access | — |
| M-Pesa rotation | | | sandbox STK + callback | blocked: no Daraja access | — |
| Voucher key rotation | 2026-11-14 21:46 EAT | workstation | dry-run + apply + verify dry-run | pass; this database held 0 encrypted rows | rotation output |
| Migration drill | | | dry-run / apply / dry-run | | |
| Restore drill | | | checksum + scratch restore | | |
| Metrics drill | | | scrape + target UP | | |
| Worker drill | | | one topology, one pass | | |
| Shutdown drill | | | `Shutdown complete`, exit 0 | | |
| CI run | | | 571 tests, coverage, audit | | |
| Public comparison pages | 2026-11-16 EAT | workstation | 6 pages + `tests/comparisonPages.test.js` + Lighthouse | 6/6 return 200; 24 tests pass; Accessibility/Best Practices/SEO 100 on sampled pages; `webcom.website` DNS/TLS still to confirm | test output |
| Production cutover | | | smoke tests | | |

## Appendix B — command index

```bash
npm run preflight [-- --json|--strict]   # readiness gate
npm run db:migrate -- --dry-run           # list pending migrations
npm run db:migrate                        # apply migrations
npm run db:backup [-- <path>]             # dump + verify + checksum + upload
npm run test:coverage                     # unit + integration coverage gate
node scripts/rotate-encryption-key.js --dry-run
node scripts/rotate-encryption-key.js
```
