# Platform migrations

Applies to the `platform` registry schema only.

Add forward-only files named `NNNN_short_description.sql`. They run in
filename order, once, and are recorded in `platform.schema_migrations`.

Never edit an applied file; add a new numbered migration instead. The baseline
`db/platform.sql` still creates the original tables.
