# Windows local startup

The persistent local PostgreSQL cluster is separate from the integration lab. It uses Ubuntu WSL, PostgreSQL tooling installed during lab setup, and port 5433. No Windows PostgreSQL service is required.

From the project directory in PowerShell:

```powershell
npm run start:local
```

The combined command starts/reuses PostgreSQL, binds the app to IPv4 loopback and disables embedded workers for local exploration. It stops before starting the app if database setup fails. Normal npm start continues to use your existing environment without starting PostgreSQL.

Open http://127.0.0.1:4000/login.html. The portal may initially list no plans because this is a fresh database. The administrator portal is at http://127.0.0.1:4000/admin/; see admin-portal.md for sign-in and supported workflows.

`db:start:local` reads the existing .env credentials and passes them over stdin, without displaying them or placing them in command arguments. It creates the project database only if absent and never resets existing passwords. It supports localhost/127.0.0.1:5433, hotspot_admin, and hotspot_billing only; other configurations require their own database setup. The helper requires Ubuntu WSL with PostgreSQL and pg_config already installed.

Data is retained under `/var/lib/hotspot-billing-local/postgresql`, not the temporary lab directory. The cluster listens on IPv4 loopback and uses password authentication for TCP. The private Unix socket is accessible to the WSL cluster owner and root; local socket authentication is trusted. Windows reaches it through WSL localhost forwarding. The helper does not register an automatic boot service: run it again after restarting Windows or shutting down WSL. Repeated calls preserve existing data and credentials. Do not run the disposable lab to start this database.

The worker override is appropriate while exploring without a router or gateway. It prevents embedded payment processing, expiry and provisioning workers from starting. Omit that override only when ready to process real jobs. Existing .env secrets and encryption keys are preserved.

Ctrl+C stops the app. PostgreSQL continues running separately. A read-only startup probe confirmed schema migration and HTTP 200 from /api/packages. No payment requests, emails or router jobs were triggered.

If connection fails, inspect the reported error code: ECONNREFUSED indicates no listener at the configured endpoint, while authentication/database errors require checking the matching .env settings. The url.parse() deprecation warning is separate from a refused database connection.

If the project is already running, npm run start:local prints its portal URLs and exits successfully instead of starting a duplicate. Another application on the same IPv4 port is reported without stopping it. A degraded project is reported as unhealthy. After code changes, restart the existing server to load the updated backend; the duplicate-start check does not hot-reload it.
