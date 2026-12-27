-- Separate prepaid Hotspot voucher packages from recurring PPPoE plans.
-- Forward-only: existing rows remain HOTSPOT packages and keep their original
-- session_duration_mins and data_cap_bytes. No issued invoice, receipt, voucher
-- or service record is rewritten.
ALTER TABLE pricing_plans
  ADD COLUMN IF NOT EXISTS plan_type VARCHAR(10) NOT NULL DEFAULT 'HOTSPOT';
ALTER TABLE pricing_plans
  ADD COLUMN IF NOT EXISTS billing_cycle_days INTEGER;

-- Hotspot voucher duration is required; PPPoE uses a billing cycle instead.
ALTER TABLE pricing_plans ALTER COLUMN session_duration_mins DROP NOT NULL;
ALTER TABLE pricing_plans DROP CONSTRAINT IF EXISTS chk_pricing_plans_duration_positive;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_pricing_plans_type' AND conrelid = 'pricing_plans'::regclass) THEN
    ALTER TABLE pricing_plans ADD CONSTRAINT chk_pricing_plans_type
      CHECK (plan_type IN ('HOTSPOT', 'PPPOE'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_pricing_plans_type_fields' AND conrelid = 'pricing_plans'::regclass) THEN
    ALTER TABLE pricing_plans ADD CONSTRAINT chk_pricing_plans_type_fields CHECK (
      (plan_type = 'HOTSPOT' AND session_duration_mins IS NOT NULL AND session_duration_mins > 0 AND billing_cycle_days IS NULL) OR
      (plan_type = 'PPPOE' AND session_duration_mins IS NULL AND data_cap_bytes IS NULL AND billing_cycle_days BETWEEN 1 AND 366)
    );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_pricing_plans_type_active
  ON pricing_plans (plan_type, price_kes ASC) WHERE is_active = TRUE;
