-- Scope the generated connection_type alias to the current tenant schema.
-- Some existing schemas already had the column from an earlier baseline run,
-- so the probe must not see another schema's copy.
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'subscriber_services' AND column_name = 'connection_type'
  ) THEN
    ALTER TABLE subscriber_services
      ADD COLUMN connection_type VARCHAR(20) GENERATED ALWAYS AS (access_type) STORED;
  END IF;
END $$;
