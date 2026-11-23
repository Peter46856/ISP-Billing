# Multi-ISP account and data foundation

The platform has two separate administration experiences:

- `/platform/`: software owner (`SUPER_ADMIN`) manages ISP onboarding, administrator accounts, password resets, and access status.
- `/admin/`: an ISP administrator (`ISP_ADMIN`) manages only that ISP's business records through the existing portal/APIs, and may invite scoped `ISP_STAFF` members through **Staff & permissions**.

This is the account/isolation foundation for leasing the software. Platform subscription plans, automated lease collection/expiry, MFA, email password recovery, custom domain routing and production capacity testing remain future work. Existing subscriber invoices belong to ISP operations, not software lease billing.

## Local migration completed on 2 November 2026

The local helper `npm run setup:platform` started the documented WSL database, made a private PostgreSQL custom-format backup, migrated the registry, then set `TENANCY_ENABLED=true` in .env. The pre-migration backup is `/var/lib/hotspot-billing-local/before-platform-7uum53zb.dump`. It contains private database data; its containing directory is private to the cluster owner/root.

Existing records stay in their original public schema under **Existing ISP** (`default`). No subscriber ownership is guessed or reassigned. An earlier migration imported the old account on this computer; it is retained until you complete owner setup. There is now no automatic username/password import, default password or requirement for ADMIN_USERNAME/ADMIN_PASSWORD_HASH in multi-ISP mode. These fields have been removed from this local .env.

### Choose your owner credentials

With the local server running, open another PowerShell in the project directory and run:

```powershell
npm run setup:owner
```

Open the private one-time link printed in that terminal. Choose YOUR username, password and confirmation on the setup page. The command never asks you to edit source/.env or put passwords in command arguments. The link expires in 30 minutes. Re-running the command invalidates earlier owner setup links. On an existing installation, redemption updates the existing owner identity in place and revokes its old sessions, preserving audit references. Do not share the owner setup link with ISP customers. The local CLI is a privileged machine-owner recovery mechanism, not an unauthenticated web endpoint; restrict access to the installation files and OS account.

For a non-local database, set `PUBLIC_BASE_URL=https://your.origin` and confirm the target explicitly:

```bash
CONFIRM_OWNER_SETUP=yes PUBLIC_BASE_URL=https://billing.example.com npm run setup:owner
```

Without `CONFIRM_OWNER_SETUP=yes` the command refuses a non-local `DB_HOST`, so a mistyped target cannot silently create an owner in the wrong database. See [`production-security.md`](production-security.md) for the full checklist.

### Let each ISP administrator choose credentials

Sign in at `/platform/` with your chosen credentials. **Onboard ISP** asks only for ISP name and portal identifier. It creates the isolated workspace and displays a private 24-hour invitation link. Share it securely with the intended ISP administrator. They open it, choose their own globally unique lowercase username/password, and then sign in at `/admin/`. The owner never needs to know that password.

For another administrator of an existing ISP (including Existing ISP), open **Admin accounts > Invite ISP admin**, select the ISP and share that invitation. **Create recovery link** issues a link for an existing ISP admin to choose replacement credentials. Issuing a recovery link does not immediately change their password; successful redemption updates it and revokes old sessions. Reissuing a targeted recovery invitation invalidates previous pending ones. Invitation delivery is manual; no emails are sent by these actions.

Invitations store only SHA-256 token digests, are single-use, expire, and assign their tenant/role on the server. Signup cannot choose SUPER_ADMIN or another tenant. Username collisions leave an invitation retryable. Audit failure rolls back account creation/update and token consumption. Passwords are bcrypt hashes. The raw link is shown only once in the portal; keep it private. Signup links put tokens in the URL fragment, not the request path/query, so normal HTTP request/referrer logs do not receive the token. The activation endpoint is rate-limited and no-store. Public signup without an invitation is unavailable.

Both roles may change passwords after signing in. Once platform accounts exist, server and standalone worker startup refuse legacy mode. Do not disable TENANCY_ENABLED to troubleshoot login. Deployment signing/encryption keys remain environment secrets; account credentials are database records, not configuration. Existing pre-migration tokens are invalid.

For another deployment, stop all old app/worker processes, back up PostgreSQL, enable multi-ISP mode and apply migrations with the updated app before starting updated workers. The Windows helper intentionally supports only this documented local database; it is not a remote production migration tool. Coordinate every instance so no old process continues serving legacy authentication during rollout.

## Isolation design and limits

`platform.tenants`, `platform.users` and `platform.audit_log` hold platform identity/control data. Each new ISP gets a generated schema `isp_<uuid without hyphens>`, containing its complete billing, network, accounting, queue and audit tables. User input cannot choose schema identifiers. The original ISP alone uses public for compatibility with existing data.

An asynchronous request context comes from verified database membership, not an ISP header/body field. Every business query/transaction sets its search_path locally to that trusted ISP schema, pg_catalog and pg_temp, and clears it through commit/rollback before the connection returns to the pool. New schemas have no public/platform fallback. Business queries without tenant context fail. Platform SQL uses a separate, explicit registry interface. PostgreSQL schema lookup behavior is described in the [official schema documentation](https://www.postgresql.org/docs/18/ddl-schemas.html).

This is an application-enforced isolation boundary in one database. The application database owner can administer every schema; there are no tenant database logins, per-tenant database roles or RLS claims. Never give an ISP the application database credentials, a SQL console or the deployment signing/encryption keys. All SQL identifiers and migrations are trusted application code. Schema separation does not protect against compromise of the application server/database owner and is not a substitute for deployment hardening or a SaaS security review. Independent databases/deployments remain an option when stronger infrastructure isolation is required.

Foreign keys, unique references, invoice numbering, receipts and worker queues remain inside the ISP schema. PostgreSQL migrations are serialized with an advisory lock and rerun for each existing schema at startup. Onboarding creates the tenant, schema, invitation and audit record in one transaction; failure rolls all of them back. Schema-per-ISP startup/migration cost grows with tenant count and has not been load-tested at commercial scale.

## Accounts and sessions

Passwords are bcrypt hashes. Passwords must be at least 12 characters and at most 72 UTF-8 bytes. JWTs identify user ID, role, tenant membership and token version, with issuer/audience/algorithm checks. Every authenticated request checks the current database account, role, membership, active status and token version. Super Admin tokens cannot use ISP business APIs; ISP tokens cannot use platform APIs. There is no owner impersonation/support access endpoint.

Password changes/resets increment token version and audit the operation. Old sessions remain revoked after an ISP is restored from suspension. Portal tokens remain memory-only; signing out clears the browser copy. Super Admin and ISP Admin grant full administration within their defined scope. ISP Staff is scoped by explicit capabilities as described below. Owner recovery uses the trusted local setup command above. ISP recovery is invitation-based. No unauthenticated email/password reset flow exists.

## Scoped ISP staff

An ISP administrator can invite staff from **Staff & permissions** in `/admin/`. The invitation is a private single-use link, valid for 24 hours, and the member chooses their own lowercase username and a password of 12-72 bytes during activation. Staff use the same `/admin/` sign-in as the ISP administrator; a password reset link follows the same one-time flow.

Staff accounts start with no access. Capabilities are granted per area as `<area>.read` or `<area>.write`: subscribers, plans, billing, payments, network, CPE and settings. Reports use `reports.read` for the summary view and a separate `reports.export` for CSV downloads. Super Admin and ISP Admin keep full access and are not listed in the permission table. Staff cannot manage staff accounts, change platform subscription settings, or reach any admin route that has not been classified in `services/adminPermissions.js`: unmapped routes fail closed. Every staff request reloads the capability set from `platform.user_permissions`, and every business query stays in the authenticated tenant schema.

Disabling a staff account or changing its permissions advances its token version, so an already issued token stops working immediately and the member signs in again. Staff accounts are never deleted: their audit and platform history is retained. Every staff change requires a reason of 10-1000 characters and the exact username typed to confirm; all such actions are written to `platform.audit_log`.

## ISP links, callbacks and RADIUS

Subscriber portal: `/login.html?isp=example-isp`. Public APIs require `?isp=example-isp` or X-ISP-Slug; the portal sends the header automatically. Unknown/suspended ISPs are unavailable. ISP Admin APIs ignore caller-supplied tenant hints and use signed membership.

Payment callbacks: `/webhooks/example-isp/mpesa` and `/webhooks/example-isp/aggregator`. Existing unscoped payment callback URLs may use `?isp=default` for the migrated ISP. Update provider registrations/reverse proxies accordingly. The M-Pesa service appends the correct ISP selector and validates that its callback path belongs to the selected ISP. Existing missing/failed-payment investigation remains necessary; no new auto-settlement assumptions are introduced.

RADIUS bridge: `/internal/radius/example-isp/authorize`, `/admit`, `/accounting`. Configure the trusted FreeRADIUS module/server for that ISP's route and secret, selected from trusted NAS/server configuration rather than an untrusted PPP username. Set a separate random bridge token via `PUT /api/platform/tenants/{id}/radius-token` with `{ "token": "a generated random value of at least 32 characters" }`. Only the digest is stored and the secret is not returned. It must match FreeRADIUS Basic credentials `billing:<token>`. The configured socket peer allowlist still applies. The migrated default ISP can retain the existing environment bridge token until a per-ISP token is set; a stored token then takes precedence. A token for one ISP does not authorize another ISP's bridge, even when private NAS addresses or usernames match. The existing FreeRADIUS templates require route/credential updates before use in multi-ISP mode.

## Credentials and workers

Each ISP configures its own encrypted gateway row using the existing `/api/admin/gateways/{provider}` API. There is not yet a gateway settings screen. Supported keys:

| Provider | Credentials |
|---|---|
| MPESA_DARAJA | consumer_key, consumer_secret, shortcode, passkey, callback_url (HTTPS), environment (sandbox/production) |
| AIRTEL_MONEY | api_key, base_url, webhook_secret |
| MIKROTIK_ROUTER | router_host (IPv4/DNS), router_port, router_user, router_pass, use_ssl (true) |

Sensitive fields use the existing deployment encryption key. M-Pesa OAuth cache entries are keyed by ISP and credential fingerprint. Tenant Hotspot router clients are built from that tenant's row and require trusted HTTPS; no shared client cache is reused across ISPs. PPPoE NAS credentials already live in the ISP schema. Disabled gateway rows stay disabled.

Only the migrated default ISP can fall back to the legacy .env gateway/router values when no provider row exists. New ISPs never inherit them. The master encryption key is shared by this deployment, not given to tenants; rotation must account for encrypted rows in all schemas.

Expiry, payment-event and network/provisioning passes iterate active ISPs and retain the same tenant context through every query and external call. Standalone workers initialize/validate database mode before starting. A tenant failure does not move its records into another queue. No workers or real network/gateway calls were enabled during local migration.

Suspension blocks new ISP logins/API/public/RADIUS requests and selection by future worker passes. It revokes admin tokens. It does not cancel work already in flight, disconnect live router sessions, refund money or automatically bill a lease. Provider callbacks for suspended tenants are rejected; upstream retries and manual reconciliation may be required. Define the operational suspension policy before automating lease expiry.

## Validation

The final run passed all 240 unit tests and lint. The isolated PostgreSQL lab covers two concurrently active ISP schemas with identical plan IDs, payment/cash references and invoice/allocation keys; guessed cross-tenant subscriber/invoice IDs; header tampering; missing-context and fallback rejection; role separation; token invalidation; worker context; gateway/cache isolation; private RADIUS tokens; onboarding audit rollback; and populated migration reruns. Logs are in artifacts/integration-lab-2026-11-02/tenant-checks.log. Existing 24 database checks and real FreeRADIUS PAP/CHAP/accounting/recovery tests also pass. Actual MikroTik hardware, tenant-specific live gateways, outbound mail and production scale remain unverified.

## Sign-in attempts

Owner login, ISP login and activation each have an independent five-failed-attempts-per-minute limit by client IP. Successes and server/service failures do not consume the allowance. Rejections return HTTP 429 with Retry-After and the remaining seconds. This is a short rate limit, not a 15-minute account lockout. Current counters are process-local; shared/persistent limits across multiple app instances remain deployment work. Account setup confirms the chosen username after successful activation.

## Find and share an invitation

After creating an invitation, a dedicated **Administrator invitation ready** dialog shows the private link, its expiry and a **Copy link** button. Click Copy link and share it privately with the intended admin using your own email/WhatsApp channel. No invitation email or message is sent automatically.

**Admin accounts > Administrator invitations** lists the latest 100 invitations and their ISP, recipient username (once accepted), expiry and status. A link issued in the current page session can be reopened with **Show / copy link**. Navigating within the portal retains that private link in memory; logging out or refreshing clears it. The database stores only its digest, so a raw link cannot be recovered later.

For a lost pending/expired link, click **Replace link**. The old link is revoked and a fresh link appears in the copy dialog. **Cancel invitation** revokes an unused link without issuing another. Accepted invitations cannot be replaced to create additional accounts; use the administrator account's recovery action instead. Replacement/revocation are audited and transactional. A **Create invitation** action is also available directly on each ISP row.


ISP router and gateway setup is now available in the portal. See [ISP setup](isp-setup.md) for the current controls and operational limits. Earlier inventory-only descriptions are superseded by this setup workflow.
