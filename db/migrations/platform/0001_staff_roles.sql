-- ISP staff accounts with scoped, per-user permissions.
-- ISP_STAFF is bound to a tenant exactly like ISP_ADMIN but never has
-- implicit access: every allowed action must be granted explicitly.
ALTER TABLE platform.users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE platform.users ADD CONSTRAINT users_role_check
  CHECK (role IN ('SUPER_ADMIN', 'ISP_ADMIN', 'ISP_STAFF'));
ALTER TABLE platform.users DROP CONSTRAINT IF EXISTS users_check;
ALTER TABLE platform.users ADD CONSTRAINT users_check CHECK (
  (role = 'SUPER_ADMIN' AND tenant_id IS NULL) OR
  (role IN ('ISP_ADMIN', 'ISP_STAFF') AND tenant_id IS NOT NULL)
);

ALTER TABLE platform.invitations DROP CONSTRAINT IF EXISTS invitations_role_check;
ALTER TABLE platform.invitations ADD CONSTRAINT invitations_role_check
  CHECK (role IN ('SUPER_ADMIN', 'ISP_ADMIN', 'ISP_STAFF'));
ALTER TABLE platform.invitations DROP CONSTRAINT IF EXISTS invitations_check;
ALTER TABLE platform.invitations ADD CONSTRAINT invitations_check CHECK (
  (role = 'SUPER_ADMIN' AND tenant_id IS NULL) OR
  (role IN ('ISP_ADMIN', 'ISP_STAFF') AND tenant_id IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS platform.user_permissions (
  user_id UUID NOT NULL REFERENCES platform.users(id) ON DELETE CASCADE,
  permission VARCHAR(60) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, permission)
);
CREATE INDEX IF NOT EXISTS idx_user_permissions_user ON platform.user_permissions(user_id);
