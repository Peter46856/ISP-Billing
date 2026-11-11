# Integration lab results – 2 November 2026

The isolated Ubuntu WSL lab completed successfully with PostgreSQL 18.6,
FreeRADIUS 3.2.8 (including the separately packaged REST module) and Node.js 22.22.1.
Tenant account checks additionally ran under Windows Node.js 24.14.1 using the project native bcrypt build against the same disposable database.
This is actual PostgreSQL and RADIUS packet validation, rather than mocked database
or HTTP-provider behavior. No MikroTik router or live payment gateway was used.

Evidence logs (public lab fixture credentials only):
- [Tenant isolation checks](../artifacts/integration-lab-2026-11-02/tenant-checks.log)
- [Database checks](../artifacts/integration-lab-2026-11-02/database-checks.log)
- [FreeRADIUS config validation](../artifacts/integration-lab-2026-11-02/radius-validate.log)
- [FreeRADIUS runtime](../artifacts/integration-lab-2026-11-02/radius-runtime.log)

## Verified results

| Check | Result |
|---|---|
| Fresh database schema, populated rerun, and rerun after settled payments/accounting | PASS |
| Actual transaction rollback removes partial subscriber state | PASS |
| Concurrent duplicate accounting writes persist one event | PASS |
| Delayed Start after Stop does not reopen the session or reduce usage | PASS |
| PostgreSQL preserves 18446744073709551615 byte counters exactly | PASS |
| Injected provisioning-outbox error rolls back payment success and voucher creation | PASS |
| Duplicate success and late failure retain one paid voucher and provisioning command | PASS |
| Concurrent login admissions reserve exactly one slot | PASS |
| Same admission token retry is idempotent | PASS |
| Class-correlated Start/Stop consumes reservation and releases capacity | PASS |
| Expired unclaimed reservation permits a subsequent login | PASS |
| Stale open session blocks login until confirmed, audited closure | PASS |
| Second real correct-password login while capacity is occupied | REJECT |
| Timestamped NAS Off/On applies only to older sessions and reservations | PASS |
| Replayed/older/missing-timestamp boundaries preserve newer state | PASS |
| Reused wire IDs with a new Class retain separate history | PASS |
| Late pre-boundary accounting cannot create orphan open sessions | PASS |
| NAS recovery audit failure rolls back the boundary and accounting changes | PASS |
| Existing Class correlations migrate without splitting a legacy session | PASS |
| Concurrent invoice retries preserve one invoice with exact minor-unit totals | PASS |
| Invoice key conflicts, overlapping periods and issued-record edits are rejected | PASS |
| Invoice audit failure rolls back issuance; populated migration preserves invoices | PASS |
| Concurrent receipt/allocation retries and partial-to-paid transitions | PASS |
| Receipt funds and invoice limits hold across competing allocations | PASS |
| Voucher-backed payments and cross-subscriber allocations are rejected | PASS |
| Successful unvouchered transaction amount converts exactly to minor units | PASS |
| Receipt/allocation audit failures roll back; immutable records survive migration | PASS |
| Two-ISP namespaces, matching IDs/references and financial balance isolation | PASS |
| Owner/ISP roles, guessed record IDs and forged tenant hints | PASS |
| Missing-context/fallback denial and pooled transaction rollback | PASS |
| Tenant gateway/OAuth cache and RADIUS secret separation | PASS |
| Suspension/password changes revoke sessions; workers select active ISPs | PASS |
| Onboarding audit failure rolls back the tenant, account and schema | PASS |
| Populated tenant migrations preserve data and reject legacy mode | PASS |
| Installed FreeRADIUS parses the bridge module and dedicated virtual server | PASS |
| Real RADIUS PAP correct password / wrong password | ACCEPT / REJECT |
| Real CHAP correct password | ACCEPT |
| Real Start / duplicate Interim / Stop / delayed Interim packets | Correct stored totals and closed state |
| Suspended service authorization | REJECT |
| Database stopped | Authorization REJECT; accounting receives no acknowledgement |
| API stopped | Authorization REJECT; accounting receives no acknowledgement |
| Database and API restarted; accounting manually replayed | Authentication and accounting recover |

The packet client was `radclient`, not a MikroTik PPPoE client. Access-Accept proves
RADIUS password verification and reply construction; it does not prove a PPP link
or actual router shaping. API/database outage recovery does not demonstrate an
automatic durable FreeRADIUS detail spool; accounting was deliberately replayed.

## Repeat the lab

The workspace must already have its Node dependencies installed (`npm install`).
The installer is limited to Ubuntu 26.04 WSL and uses temporary official main/universe
APT sources. It installs tooling, suppresses automatic package service startup,
and disables boot startup only for newly installed PostgreSQL/FreeRADIUS services.
It leaves pre-existing service configuration alone. These are persistent tooling
packages, not an uninstalled/container-only environment.

From PowerShell in the repository:

```powershell
# One-time tooling installation; requires root inside WSL.
wsl -d Ubuntu -u root -- bash scripts/lab/install-wsl.sh

# Repeatable integration run.
npm run test:integration:wsl
```

The runner detects a non-root UID 1000/SUDO_USER for PostgreSQL and creates a fresh
`/var/tmp/hotspot-billing-lab-*` directory. It never uses the project `.env`: lab entry
points set fixed loopback-only database settings, then execute from the temporary
working directory. Test passwords in scripts are public lab fixtures only.

Reserved loopback ports are PostgreSQL TCP 15432, bridge HTTP 14000, RADIUS auth UDP
18120 and accounting UDP 18130. A preflight refuses occupied ports. FreeRADIUS uses
a copied configuration under the temporary directory; the installed system config
is not overwritten. The runner does not start the project's billing server, workers,
payment requests or router integrations.

On exit, including failed checks, the runner stops the processes and disposable
PostgreSQL cluster that it started. It retains lab logs/data for inspection and
prints their location. Logs and a success/failure marker are also copied to the workspace artifacts
directory before exit. Failed runs retain their diagnostics too. Those directories can be removed later after inspecting
the exact printed path. No automatic recursive deletion is performed by the runner.

## Findings and limits

Ubuntu packages `freeradius-rest` separately: installing `freeradius` alone leaves
rlm_rest unavailable. The installer and operator guide now name that dependency.
The initial harness PostgreSQL binary lookup and Windows shell line endings were
corrected before the successful run. A repeat run found that an immediate accounting retry did not receive a response
after API restart. Accounting readiness now retries up to five times,
while the outage test still requires no acknowledgement. Authentication checks now match the actual received packet type, excluding radclient diagnostic text such as "Expected Access-Accept got Access-Reject". Expected successful authentication permits up to five bounded recovery attempts after restart; expected rejection still uses a single attempt. The latest run also validates the centralized admission/recovery upgrade described
in radius-concurrency.md, including the updated post-auth FreeRADIUS policy.

Still unverified: RouterOS profile behavior, real PPPoE dialing, session disconnect,
NAS shared-secret/source behavior on a router, actual router reboot behavior, real router concurrent-session behavior,
FreeRADIUS durable outage spooling, and live M-Pesa reconciliation. There is no spare
router/CHR available according to the user. Do not treat this lab as production signoff
for those behaviors. PostgreSQL versions 13–17 were not exercised in this run.
