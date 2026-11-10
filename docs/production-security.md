# Production security and secret rotation

This document covers the controls that must be in place before exposing the
app to the internet, and the exact procedure for rotating every secret that
has ever been committed, logged, or pasted into a chat. It is the companion
to the "Exposing webhooks" and "Backup & migration" sections of `README.md`
and to the day-two runbook in [`operations.md`](operations.md).

The short version: the app is safe to start only after you have rotated the
provider credentials outside this repository, populated the M-Pesa allowlists,
and confirmed `TRUST_PROXY` matches how you actually terminate TLS.

---

## 1. Treat the old `.env` as burned

An earlier revision shipped a real `.env`, `.env.txt`, and example values that
contained live-looking credentials:

- `DB_PASSWORD`
- `MIKROTIK_PASSWORD`
- `MPESA_CONSUMER_KEY` / `MPESA_CONSUMER_SECRET` / `MPESA_PASSKEY`
- `AGGREGATOR_API_KEY` / `AGGREGATOR_WEBHOOK_SECRET`
- `JWT_SECRET`
- `OPS_HEALTH_TOKEN`
- `VOUCHER_ENCRYPTION_KEY`

Rotating only the application-side values is **not enough** for the provider
credentials: anyone with the old values can still charge, query, or log in at
Safaricom, on the router, or in Postgres. Work through the table below.
"Done in repo" means the code/template no longer carries the value, but the
external system still must be changed by you.

| Secret | Where it is rotated | Done in repo |
|---|---|---|
| `DB_PASSWORD` | `ALTER ROLE hotspot_admin PASSWORD '...'` in Postgres, then update `.env` | `.env.example` sanitized |
| `MIKROTIK_PASSWORD` | On the router: create a new `billing-svc` password / user | init script has a rejected placeholder |
| `MPESA_*` | Safaricom Daraja portal: regenerate consumer key/secret and passkey | `.env.example` sanitized |
| `AGGREGATOR_*` | Aggregator dashboard | `.env.example` sanitized |
| `JWT_SECRET` | Generate a new 96-hex-char value; all admin sessions are invalidated | generated a new value |
| `OPS_HEALTH_TOKEN` | Generate a new 64-hex-char value | generated a new value |
| `VOUCHER_ENCRYPTION_KEY` | Re-encrypt the database with `scripts/rotate-encryption-key.js` | script added; run pending |

Generate new application secrets with:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"  # JWT_SECRET
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"  # OPS_HEALTH_TOKEN
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"  # VOUCHER_ENCRYPTION_KEY
```

`JWT_SECRET` and `OPS_HEALTH_TOKEN` are safe to replace with a simple restart.
Rotating them logs every operator out, which is expected and cheap.

### Rotating the voucher encryption key

`VOUCHER_ENCRYPTION_KEY` is not a signing key — it decrypts stored ciphertext
(voucher passwords, router/network passwords, gateway credentials, WhatsApp
tokens, ACS passwords). Changing it without migrating the data makes every
stored secret unreadable. Use the bundled script:

```powershell
# 1. Back up the database first (see README "Backup & migration strategy").
# 2. Put both keys in the environment for this one run only:
$env:OLD_VOUCHER_ENCRYPTION_KEY = '<current 64 hex chars>'
$env:NEW_VOUCHER_ENCRYPTION_KEY = '<new 64 hex chars>'

# 3. Prove the migration without writing anything:
node scripts/rotate-encryption-key.js --dry-run

# 4. Commit the re-encryption (per-schema transaction, rolls back on error):
node scripts/rotate-encryption-key.js
```

The script walks `public`, every `isp_*` tenant schema, and the `platform`
schema. It covers:

- `hotspot_users.password`
- `network_access_servers.encrypted_password`
- `service_network_configs.encrypted_password`
- tenant `gateways_config.credentials_json` (`consumer_secret`, `passkey`,
  `webhook_secret`, `router_pass`, `api_key`)
- `platform.payment_gateways.credentials_json`
- `platform.notification_gateways.credentials_json`
- `platform.whatsapp_cloud_gateway.encrypted_access_token`
- `platform.acs_connection.encrypted_password`

Only after the commit succeeds, update `VOUCHER_ENCRYPTION_KEY` in `.env` to
the new value and restart the app and every worker. If any row cannot be
decrypted with either key the script throws and rolls that schema back; do not
"fix" it by deleting rows — restore the backup and investigate.

Run this during a maintenance window with all workers stopped, otherwise a
worker can write ciphertext with the old key while the script is running.

---

## 2. Fail-closed M-Pesa callback verification

Two middleware guards protect payment callbacks:

| Guard | Route class | Empty allowlist | Untrusted source |
|---|---|---|---|
| `verifyMpesaSource` | STK callbacks (`/webhooks/mpesa`, platform `.../webhooks/mpesa`) | 503 in production, warn + pass in dev/test | 403 |
| `requireC2bSource` | C2B confirmation/validation (credits money) | 503 always | 403 |

Entries may be exact IPs, CIDR blocks, or legacy dotted prefixes:

```dotenv
MPESA_TRUSTED_IPS=196.201.214.0/24,196.201.215.10,2c0f:fa00::/32
MPESA_C2B_TRUSTED_IPS=196.201.214.0/24
```

Populate both with Safaricom's **current published Daraja outbound ranges**;
the values above are examples, not a guarantee. `MPESA_TRUSTED_IPS` may be
left empty while testing a sandbox locally, but in production an empty list
rejects all callbacks rather than trusting them. That is intentional: a
misconfigured allowlist must stop payments, not silently accept forged ones.

This application-level check is defense in depth. It does **not** replace
network allowlisting at your tunnel/proxy/firewall. The proxy must overwrite
(or strip) client-supplied forwarding headers and only forward the webhook
paths.

### `TRUST_PROXY`

`TRUST_PROXY` defaults to `false`. Set it to `true` (or a hop count/trusted
proxy list) **only** when a reverse proxy or tunnel overwrites `X-Forwarded-For`.
If it is `true` while the app is directly reachable, a client can spoof its IP,
defeat the M-Pesa allowlist, and evade per-IP rate limits. If it is `false`
behind a proxy, every request appears to come from the proxy and the allowlist
will reject legitimate callbacks.

<details>
<summary>Express <code>trust proxy</code> values</summary>

`config/env.js` currently parses `TRUST_PROXY` as a boolean, so keep it
`true`/`false`. If you later need a hop count or subnet list, change the parser
deliberately and re-test the callback path.
</details>

---

## 3. `PUBLIC_BASE_URL` and owner bootstrap

One-time invitation links (owner setup, ISP admin invitations, recovery links)
are absolute URLs. Set the public origin so they are usable from outside the
box:

```dotenv
PUBLIC_BASE_URL=https://billing.example.com
```

With it empty, the CLI falls back to `http://127.0.0.1:<PORT>`, which is only
useful for a local installation.

Create the platform owner with:

```bash
# Local installation (no confirmation needed):
npm run setup:owner

# Non-local/production database (explicit confirmation + public URL required):
CONFIRM_OWNER_SETUP=yes PUBLIC_BASE_URL=https://billing.example.com npm run setup:owner
```

The command requires `TENANCY_ENABLED=true`, prints a single-use link that
expires in 30 minutes, and writes no credentials to source or `.env`. For a
non-local target it refuses to run unless `CONFIRM_OWNER_SETUP=yes`, so a
mistyped `DB_HOST` cannot quietly create an owner in an unexpected database.
It also refuses non-local targets without `PUBLIC_BASE_URL`.

The invitation token is placed in the URL fragment (`/activate/#...`), so it is
not sent to the server in request paths or referrer headers. Treat the printed
link as a password: anyone who opens it first becomes the owner.

---

## 4. Docker and repository hygiene

- `.gitignore` excludes `.env`, `.env.*` (except `.env.example`), keys,
  `node_modules`, artifacts, dumps, backups and logs.
- `.dockerignore` excludes the same, plus tests, docs and deploy assets.
- The `Dockerfile` copies an explicit runtime tree and never `COPY . .`, so a
  local `.env` or host `node_modules` cannot be baked into the image.
- The container runs as the unprivileged `hotspot` user with a `HEALTHCHECK`.
- Secrets are injected at runtime (`env_file` / orchestrator secret store), not
  at build time.

Rebuild and re-deploy after changing any environment variable; the image does
not embed `.env`.

---

## 5. Pre-flight checklist

- [ ] Every provider credential in the table above rotated at the provider.
- [ ] New `JWT_SECRET` and `OPS_HEALTH_TOKEN` deployed.
- [ ] `VOUCHER_ENCRYPTION_KEY` rotated with `scripts/rotate-encryption-key.js`
      during a maintenance window, then `.env` updated and all processes
      restarted.
- [ ] `MPESA_TRUSTED_IPS` and `MPESA_C2B_TRUSTED_IPS` populated from
      Safaricom's current published ranges.
- [ ] `TRUST_PROXY` matches the actual TLS termination setup.
- [ ] `PUBLIC_BASE_URL` set to the real HTTPS origin.
- [ ] Reverse proxy overwrites forwarding headers and forwards only webhook
      paths.
- [ ] `MPESA_CALLBACK_URL` points at the public HTTPS origin.
- [ ] Owner created via `npm run setup:owner`; setup link not shared.
- [ ] Nightly `pg_dump` backup tested by restoring into a scratch database.
- [ ] `.env` is not tracked by git (`git status` is clean of secrets).
