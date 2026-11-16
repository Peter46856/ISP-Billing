# Testing guide

Four levels, from fastest to most realistic:

1. Automated unit and integration tests.
2. Read-only preflight checks.
3. A local smoke test of the running server.
4. Operational drills on staging (migrations, restore, metrics, workers,
   shutdown).

Run levels 1–3 on this machine. Level 4 needs a staging host and is documented
in [`go-live-checklist.md`](go-live-checklist.md) §5.

---

## 0. Prerequisites

```powershell
npm ci
npm run db:start:local      # starts the persistent WSL PostgreSQL on 5433
```

`db:start:local` is idempotent and preserves existing data. If the WSL instance
has shut down (for example after a reboot), run it again before integration
tests.

The unit suite fakes the database, so `npm test` works without PostgreSQL. The
integration suite is skipped unless `TEST_DATABASE_URL` is set.

---

## 1. Automated tests

### Unit, lint and dependency audit

```powershell
npm test
npm run lint
npm audit --omit=dev
```

Expected:

- `45 passed, 1 skipped` suites, `562 passed, 9 skipped` tests.
- ESLint exits `0`.
- Audit reports `found 0 vulnerabilities`.

The 9 skipped tests are the real-Postgres integration suite; the next command
runs them.

### Real-Postgres integration tests

Build `TEST_DATABASE_URL` from the already-loaded config so the password is
never printed:

```powershell
npm run db:start:local
$env:TEST_DATABASE_URL = node -e "const c=require('./config/env').db; const u=new URL('postgres://x'); u.username=c.user; u.password=c.password; u.hostname=(c.host==='localhost'?'127.0.0.1':c.host); u.port=String(c.port); u.pathname='/'+c.database; process.stdout.write(u.toString())"

npm run test:integration
```

Expected: **9 passed**, covering:

- migrations apply in order, are idempotent, and reject checksum drift;
- retention deletes only old terminal rows (payment events, provisioning jobs,
  audit logs);
- a zero-day retention window deletes nothing;
- receipt and allocation reversals behave correctly against real Postgres;
- the backup script dumps, verifies with `pg_restore -l`, and writes a
  `.sha256` sidecar.

Safety: the suite creates and drops a `it_<hex>` schema in the target database.
It never touches existing rows, and the backup test writes only to a temporary
directory.

### Coverage gate

```powershell
npm run test:coverage
```

Expected: `571 passed` when `TEST_DATABASE_URL` is set (`562 passed, 9 skipped` without it), and coverage at or above:

| Metric | Gate |
|---|---|
| Statements | 50% |
| Branches | 45% |
| Functions | 48% |
| Lines | 54% |

Clear `TEST_DATABASE_URL` afterwards if you do not want later commands to hit
the database:

```powershell
Remove-Item Env:TEST_DATABASE_URL
```

---

## 2. Preflight

```powershell
npm run preflight
npm run preflight -- --json | ConvertFrom-Json
npm run preflight -- --strict
```

`--strict` exits `1` on warnings. On this machine the expected state before the
go-live checklist is complete is **0 failures and 4 warnings** (sandbox M-Pesa,
two empty trusted-IP lists, no off-box backup command).

Verify it fails closed when the database is unreachable:

```powershell
$env:DB_PORT='1'
node scripts/preflight.js
$LASTEXITCODE          # 1
Remove-Item Env:DB_PORT
```

Expected: `[FAIL] database`, `[SKIP] migrations`, exit code `1`.

`--json` must be pure JSON (no log lines), so this should print `ok=False`:

```powershell
$env:DB_PORT='1'
(node scripts/preflight.js --json | ConvertFrom-Json).summary.ok
Remove-Item Env:DB_PORT
```

---

## 3. Local smoke test

Run the automated smoke test:

```powershell
npm run test:smoke
```

It boots the real server on `SMOKE_PORT` (default `14002`) with background
workers disabled, checks health, auth boundaries, stable error codes,
request-id handling, security headers, admin-portal serving and the `/vs/`
comparison hub, then shuts the server down. It prints `PASS`/`FAIL` per check
and exits non-zero on failure.
The database must be running (`npm run db:start:local`); the script never
touches the normal development server on `PORT`.

The manual checks below remain useful when you want to inspect the raw
responses yourself.

`npm run start:local` starts the database, binds only to `127.0.0.1`, and sets
`RUN_WORKERS_EMBEDDED=false` so no background worker sends notifications or
touches the router during the test.

Terminal 1:

```powershell
npm run start:local
```

Wait for `[SERVER] Listening on 127.0.0.1:4000`.

Terminal 2:

```powershell
# Basic health: 200 {"status":"ok"}
curl.exe -s http://127.0.0.1:4000/health

# Pages
start http://127.0.0.1:4000/            # captive portal
start http://127.0.0.1:4000/admin/      # ISP admin login
start http://127.0.0.1:4000/platform/   # owner portal (tenancy builds)
```

Token-protected endpoints (the token stays in the variable, not in output):

```powershell
$token = ((Get-Content .env | Where-Object { $_ -match '^OPS_HEALTH_TOKEN=' }) -split '=', 2)[1]

curl.exe -s -H "Authorization: Bearer $token" http://127.0.0.1:4000/health/attention
curl.exe -s -H "Authorization: Bearer $token" http://127.0.0.1:4000/metrics | Select-Object -First 20

# Without a token: 401
curl.exe -s -o NUL -w "%{http_code}`n" http://127.0.0.1:4000/metrics
```

Check the hardening behaviour:

```powershell
# 404 with a stable code and a generated request id
curl.exe -i http://127.0.0.1:4000/not-a-route

# Caller-supplied request id is echoed when valid
curl.exe -i -H "X-Request-Id: smoke-test-0001" http://127.0.0.1:4000/health

# Invalid JSON: 400 INVALID_JSON, not 500
curl.exe -i -X POST http://127.0.0.1:4000/api/admin/login `
  -H "Content-Type: application/json" --data-raw "{broken"
```

Admin login (use a disposable test password; do not paste the production one):

```powershell
$body = @{ username = 'admin'; password = 'your-test-password' } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:4000/api/admin/login `
  -ContentType 'application/json' -Body $body
```

A successful login returns a JWT. A wrong password returns `401` and is rate
limited after repeated attempts.

### Optional: payment flow

A full sandbox payment needs all of:

- valid Safaricom sandbox credentials in `.env`;
- a public HTTPS callback URL (ngrok/Cloudflare Tunnel);
- `MPESA_TRUSTED_IPS` containing Safaricom's sandbox ranges;
- `TRUST_PROXY=true` when a tunnel forwards `X-Forwarded-For`.

Then:

```powershell
curl.exe -s http://127.0.0.1:4000/api/packages
curl.exe -s -X POST http://127.0.0.1:4000/api/payments/initiate `
  -H "Content-Type: application/json" `
  --data-raw '{"plan_id":1,"phone":"0712345678","provider":"mpesa"}'
```

Approve the STK prompt, then poll `GET /api/status/<checkoutRequestId>` until
`SUCCESS`. Without a reachable MikroTik router the voucher stays in
`provisioning_queue`; that is expected and is what the reconciliation worker
retries.

Stop the server with `Ctrl+C` in terminal 1. Windows does not deliver a
graceful `SIGTERM` this way; test the shutdown drain on Linux staging.

---

## 4. Backup drill (local)

```powershell
$dir = Join-Path $env:TEMP "hb-backup-$(Get-Random)"
npm run db:backup -- "$dir\"
Get-ChildItem $dir
```

Expected output includes:

```
[BACKUP] Read-back verification succeeded.
[BACKUP] SHA-256 <digest>
```

and two files: `hotspot_billing-*.dump` and `*.dump.sha256`.

Restore it into a scratch database using the full procedure in
[`go-live-checklist.md`](go-live-checklist.md) §2.3. Clean up the temp
directory afterwards:

```powershell
Remove-Item -Recurse -Force $dir
```

---

## 5. What to test on staging

These cannot be proven locally:

| Drill | Why it needs staging |
|---|---|
| Migration apply + rerun | Real production schema size and lock behaviour |
| Restore from the off-box copy | Proves the remote artifact, not just the local dump |
| Prometheus scrape + alert delivery | Real scraper, network path and receiver |
| Worker topology | Real systemd/Compose/PM2 units |
| `SIGTERM` drain | Linux signals and supervisor stop timeout |
| M-Pesa callback | Public HTTPS URL and Safaricom source ranges |
| CI | GitHub-hosted Postgres service and branch protection |

Follow [`go-live-checklist.md`](go-live-checklist.md) §5 and record each result.

---

## 6. CI

After pushing:

```powershell
git push -u origin HEAD
gh run watch
gh run view --log-failed
```

The `CI / test` job must run 46 suites / 571 tests (integration included), the
audit gate, lint, and upload the coverage artifact. See
[`go-live-checklist.md`](go-live-checklist.md) §6 for branch protection and
common failures.

---

## 7. Pass criteria

| Level | Pass means |
|---|---|
| Unit | 562 pass, 9 integration skipped, lint clean, audit 0 |
| Integration | 9 pass against real Postgres, throwaway schema removed |
| Coverage | 571 pass and all four thresholds met |
| Preflight | 0 failures; warnings only for genuinely unconfigured externals |
| Smoke | `/health` 200, token routes 200/401 correctly, 404/400 codes and request id correct |
| Public pages | six `/vs/` pages return 200 with canonical/OG metadata, dated sources and no banned claims |
| Backup | dump + sidecar created, read-back verification succeeded |
| Staging | all five drills recorded in the evidence log |
| CI | green required check on `master` |
