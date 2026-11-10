# Tenant migrations

Applies to `public` and every `isp_<uuid>` tenant schema.

Add forward-only files named `NNNN_short_description.sql` (for example
`0001_add_service_flag.sql`). Files run in filename order, once per schema,
inside the startup/tenant-creation transaction.

Rules:

- Never edit a file after it has been applied — its checksum is recorded and a
  mismatch aborts startup. Add a new numbered file instead.
- Keep statements idempotent where possible (`IF NOT EXISTS`, `ADD COLUMN IF
  NOT EXISTS`) so re-running against a partially upgraded install is safe.
- The baseline `db/schema.sql` still creates the original tables; new work goes
  here.
