-- =====================================================================
-- HOTSPOT BILLING & ORCHESTRATION SYSTEM
-- PostgreSQL Schema (DDL) - Production Ready - Revision 2
-- Target: PostgreSQL 13+
--
-- CHANGES IN THIS REVISION:
--   - hotspot_users.password is now stored as an AES-256-GCM ciphertext
--     (application-layer encrypted), never plaintext.
--   - Added provisioning_queue for durable MikroTik retry/reconciliation.
--   - Added admin_audit_log for administration action tracking.
--   - Added is_disabled tracking columns used by the expiry worker.
-- =====================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE OR REPLACE FUNCTION set_updated_at_timestamp()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- =====================================================================
-- TABLE: gateways_config
-- =====================================================================
CREATE TABLE IF NOT EXISTS gateways_config (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider_name       VARCHAR(50) NOT NULL,
    credentials_json    JSONB NOT NULL,
    is_active           BOOLEAN NOT NULL DEFAULT TRUE,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT uq_gateways_provider_name UNIQUE (provider_name),
    CONSTRAINT chk_gateways_provider_name_valid CHECK (
        provider_name IN ('MPESA_DARAJA', 'AIRTEL_MONEY', 'MIKROTIK_ROUTER', 'CASH_MANUAL', 'AFRICAS_TALKING_SMS')
    )
);

-- The inline constraint above is skipped by CREATE TABLE IF NOT EXISTS on an
-- existing database, so replace it every startup to admit the ISP's own SMS
-- gateway without touching stored credentials.
ALTER TABLE gateways_config DROP CONSTRAINT IF EXISTS chk_gateways_provider_name_valid;
ALTER TABLE gateways_config ADD CONSTRAINT chk_gateways_provider_name_valid CHECK (
    provider_name IN ('MPESA_DARAJA', 'AIRTEL_MONEY', 'MIKROTIK_ROUTER', 'CASH_MANUAL', 'AFRICAS_TALKING_SMS')
);

COMMENT ON COLUMN gateways_config.credentials_json IS 'Opaque JSON blob. Sensitive fields (consumer_secret, passkey, router_pass) MUST be encrypted at rest by the application before insert (see utils/crypto.js encryptSecret). Only decrypted in-memory when a gateway call is made.';

DROP TRIGGER IF EXISTS trg_gateways_config_updated_at ON gateways_config;
CREATE TRIGGER trg_gateways_config_updated_at
    BEFORE UPDATE ON gateways_config
    FOR EACH ROW EXECUTE FUNCTION set_updated_at_timestamp();

CREATE INDEX IF NOT EXISTS idx_gateways_provider_active
    ON gateways_config (provider_name) WHERE is_active = TRUE;


-- =====================================================================
-- TABLE: pricing_plans
-- =====================================================================
CREATE TABLE IF NOT EXISTS pricing_plans (
    id                      SERIAL PRIMARY KEY,
    plan_name               VARCHAR(100) NOT NULL,
    price_kes               NUMERIC(10, 2) NOT NULL,
    speed_limit_up_down     VARCHAR(50) NOT NULL,
    session_duration_mins   INTEGER NOT NULL,
    data_cap_bytes          BIGINT,
    is_active               BOOLEAN NOT NULL DEFAULT TRUE,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT uq_pricing_plans_plan_name UNIQUE (plan_name),
    CONSTRAINT chk_pricing_plans_price_non_negative CHECK (price_kes >= 0),
    CONSTRAINT chk_pricing_plans_duration_positive CHECK (session_duration_mins > 0),
    CONSTRAINT chk_pricing_plans_data_cap_non_negative CHECK (
        data_cap_bytes IS NULL OR data_cap_bytes >= 0
    ),
    CONSTRAINT chk_pricing_plans_speed_format CHECK (
        speed_limit_up_down ~ '^[0-9]+[kKmMgG]?/[0-9]+[kKmMgG]?$'
    )
);

DROP TRIGGER IF EXISTS trg_pricing_plans_updated_at ON pricing_plans;
CREATE TRIGGER trg_pricing_plans_updated_at
    BEFORE UPDATE ON pricing_plans
    FOR EACH ROW EXECUTE FUNCTION set_updated_at_timestamp();

CREATE INDEX IF NOT EXISTS idx_pricing_plans_active
    ON pricing_plans (id) WHERE is_active = TRUE;
CREATE INDEX IF NOT EXISTS idx_pricing_plans_active_price
    ON pricing_plans (price_kes ASC) WHERE is_active = TRUE;


-- =====================================================================
-- TABLE: transactions
-- =====================================================================
CREATE TABLE IF NOT EXISTS transactions (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider                VARCHAR(50) NOT NULL,
    reference_id            VARCHAR(100),
    phone                   VARCHAR(15) NOT NULL,
    amount                  NUMERIC(10, 2) NOT NULL,
    status                  VARCHAR(20) NOT NULL DEFAULT 'PENDING',
    plan_id                 INTEGER NOT NULL,
    raw_callback_payload    JSONB,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT fk_transactions_plan_id
        FOREIGN KEY (plan_id) REFERENCES pricing_plans (id)
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT chk_transactions_amount_non_negative CHECK (amount >= 0),
    CONSTRAINT chk_transactions_status_valid CHECK (
        status IN ('PENDING', 'SUCCESS', 'FAILED', 'CANCELLED', 'TIMEOUT', 'REVERSED')
    ),
    CONSTRAINT chk_transactions_phone_format CHECK (
        phone ~ '^(2547|2541)[0-9]{8}$'
    )
);

COMMENT ON COLUMN transactions.reference_id IS 'Provider-issued reference: M-Pesa CheckoutRequestID at initiation, MpesaReceiptNumber after confirmation, or the aggregator transaction reference.';

DROP TRIGGER IF EXISTS trg_transactions_updated_at ON transactions;
CREATE TRIGGER trg_transactions_updated_at
    BEFORE UPDATE ON transactions
    FOR EACH ROW EXECUTE FUNCTION set_updated_at_timestamp();

CREATE UNIQUE INDEX IF NOT EXISTS idx_transactions_reference_id
    ON transactions (reference_id) WHERE reference_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_transactions_status
    ON transactions (status);
CREATE INDEX IF NOT EXISTS idx_transactions_phone_created_at
    ON transactions (phone, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_transactions_plan_id
    ON transactions (plan_id);
CREATE INDEX IF NOT EXISTS idx_transactions_pending_created_at
    ON transactions (created_at) WHERE status = 'PENDING';


-- =====================================================================
-- TABLE: hotspot_users
-- password is now an AES-256-GCM ciphertext string (format: iv:tag:data,
-- all hex-encoded — see utils/crypto.js), never plaintext.
-- =====================================================================
CREATE TABLE IF NOT EXISTS hotspot_users (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    username            VARCHAR(64) NOT NULL,
    password            TEXT NOT NULL,
    profile_name        VARCHAR(50) NOT NULL,
    transaction_id      UUID,
    is_active           BOOLEAN NOT NULL DEFAULT TRUE,
    router_provisioned  BOOLEAN NOT NULL DEFAULT FALSE,
    disabled_at         TIMESTAMPTZ,
    credentials_delivered_at TIMESTAMPTZ,
    expires_at          TIMESTAMPTZ NOT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT uq_hotspot_users_username UNIQUE (username),
    CONSTRAINT fk_hotspot_users_transaction_id
        FOREIGN KEY (transaction_id) REFERENCES transactions (id)
        ON DELETE SET NULL ON UPDATE CASCADE
);

COMMENT ON COLUMN hotspot_users.password IS 'AES-256-GCM ciphertext (iv:authTag:ciphertext, hex-encoded). Decrypted only in-memory when needed for MikroTik provisioning or one-time display to the paying customer. Never logged or returned via any API after initial issuance.';
COMMENT ON COLUMN hotspot_users.router_provisioned IS 'TRUE once createOrUpdateMikrotikUser has confirmed success on the router. FALSE entries are picked up by the reconciliation worker.';
COMMENT ON COLUMN hotspot_users.credentials_delivered_at IS 'Set the first time GET /api/status/:id successfully decrypts and returns this voucher password to the portal. Subsequent polls of the same transaction return the credentials again only within a short grace window, preventing indefinite plaintext exposure via repeated polling.';

DROP TRIGGER IF EXISTS trg_hotspot_users_updated_at ON hotspot_users;
CREATE TRIGGER trg_hotspot_users_updated_at
    BEFORE UPDATE ON hotspot_users
    FOR EACH ROW EXECUTE FUNCTION set_updated_at_timestamp();

CREATE INDEX IF NOT EXISTS idx_hotspot_users_username_lookup
    ON hotspot_users (username);
CREATE INDEX IF NOT EXISTS idx_hotspot_users_expires_at
    ON hotspot_users (expires_at) WHERE is_active = TRUE;
CREATE INDEX IF NOT EXISTS idx_hotspot_users_transaction_id
    ON hotspot_users (transaction_id);
CREATE INDEX IF NOT EXISTS idx_hotspot_users_unprovisioned
    ON hotspot_users (created_at) WHERE router_provisioned = FALSE AND is_active = TRUE;


-- =====================================================================
-- TABLE: provisioning_queue
-- Durable retry/reconciliation queue for MikroTik router operations.
-- Populated whenever createOrUpdateMikrotikUser (or a delete) fails, so
-- an operational failure never depends solely on an in-memory retry.
-- =====================================================================
CREATE TABLE IF NOT EXISTS provisioning_queue (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    hotspot_user_id     UUID NOT NULL,
    operation           VARCHAR(20) NOT NULL,
    status              VARCHAR(20) NOT NULL DEFAULT 'PENDING',
    attempts            INTEGER NOT NULL DEFAULT 0,
    max_attempts        INTEGER NOT NULL DEFAULT 8,
    last_error          TEXT,
    next_attempt_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT fk_provisioning_queue_hotspot_user
        FOREIGN KEY (hotspot_user_id) REFERENCES hotspot_users (id)
        ON DELETE CASCADE,
    CONSTRAINT chk_provisioning_queue_operation CHECK (
        operation IN ('CREATE_OR_UPDATE', 'DELETE')
    ),
    CONSTRAINT chk_provisioning_queue_status CHECK (
        status IN ('PENDING', 'PROCESSING', 'SUCCESS', 'FAILED_PERMANENTLY')
    )
);

COMMENT ON TABLE provisioning_queue IS 'Durable queue consumed by workers/reconciliationWorker.js. Ensures router provisioning failures are retried with backoff instead of only being logged.';

DROP TRIGGER IF EXISTS trg_provisioning_queue_updated_at ON provisioning_queue;
CREATE TRIGGER trg_provisioning_queue_updated_at
    BEFORE UPDATE ON provisioning_queue
    FOR EACH ROW EXECUTE FUNCTION set_updated_at_timestamp();

CREATE INDEX IF NOT EXISTS idx_provisioning_queue_pending_due
    ON provisioning_queue (next_attempt_at)
    WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS idx_provisioning_queue_hotspot_user
    ON provisioning_queue (hotspot_user_id);


-- =====================================================================
-- TABLE: admin_audit_log
-- Tracks every administrative action (gateway config changes, plan
-- edits, manual voucher actions) for accountability.
-- =====================================================================
CREATE TABLE IF NOT EXISTS admin_audit_log (
    id                  BIGSERIAL PRIMARY KEY,
    admin_username      VARCHAR(100) NOT NULL,
    action               VARCHAR(100) NOT NULL,
    resource_type        VARCHAR(50),
    resource_id           VARCHAR(100),
    details_json          JSONB,
    ip_address             VARCHAR(45),
    created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_log_created_at
    ON admin_audit_log (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_log_admin_username
    ON admin_audit_log (admin_username, created_at DESC);

-- =====================================================================
-- END OF SCHEMA
-- =====================================================================

-- Additive migration: preserve checkout references used by callbacks and portal polling.
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS receipt_reference VARCHAR(100);
CREATE UNIQUE INDEX IF NOT EXISTS idx_transactions_provider_receipt
    ON transactions(provider, receipt_reference) WHERE receipt_reference IS NOT NULL;
ALTER TABLE provisioning_queue ADD COLUMN IF NOT EXISTS claim_token UUID;

-- Durable callback inbox. Payloads contain payment PII; restrict database access.
CREATE TABLE IF NOT EXISTS payment_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider VARCHAR(50) NOT NULL CHECK (provider IN ('MPESA_DARAJA', 'AIRTEL_MONEY')),
    payload_hash VARCHAR(64) NOT NULL,
    payload JSONB NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'PROCESSED', 'REVIEW')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    processed_at TIMESTAMPTZ,
    UNIQUE(provider, payload_hash)
);
CREATE INDEX IF NOT EXISTS idx_payment_events_due ON payment_events(next_attempt_at)
    WHERE status = 'PENDING';


-- Exception disposition is distinct from successful processing.
ALTER TABLE payment_events DROP CONSTRAINT IF EXISTS payment_events_status_check;
ALTER TABLE payment_events ADD CONSTRAINT payment_events_status_check
    CHECK (status IN ('PENDING', 'PROCESSED', 'REVIEW', 'DISMISSED'));

CREATE TABLE IF NOT EXISTS settlement_imports (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider VARCHAR(50) NOT NULL CHECK (provider IN ('MPESA_DARAJA', 'AIRTEL_MONEY')),
    source_reference VARCHAR(200) NOT NULL,
    payload_hash VARCHAR(64) NOT NULL,
    imported_by VARCHAR(100) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(provider, source_reference)
);
CREATE TABLE IF NOT EXISTS settlement_entries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    import_id UUID NOT NULL REFERENCES settlement_imports(id),
    receipt_reference VARCHAR(100) NOT NULL,
    checkout_reference VARCHAR(100),
    amount NUMERIC(10,2) NOT NULL CHECK (amount > 0),
    currency VARCHAR(3) NOT NULL CHECK (currency = 'KES'),
    transaction_id UUID REFERENCES transactions(id),
    outcome VARCHAR(30) NOT NULL CHECK (outcome IN
        ('MATCHED', 'UNMATCHED', 'AMBIGUOUS', 'AMOUNT_MISMATCH', 'STATUS_MISMATCH', 'RECEIPT_MISMATCH', 'REFERENCE_MISMATCH')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(import_id, receipt_reference)
);

CREATE TABLE IF NOT EXISTS payment_status_checks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    transaction_id UUID NOT NULL REFERENCES transactions(id),
    requested_by VARCHAR(100) NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED', 'OBSERVED', 'ERROR')),
    evidence JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_payment_status_checks_transaction ON payment_status_checks(transaction_id, created_at DESC);


-- Subscriber identity is separate from a payer phone number or access credential.
CREATE TABLE IF NOT EXISTS subscribers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    external_reference VARCHAR(100) NOT NULL UNIQUE,
    display_name VARCHAR(200) NOT NULL CHECK (length(trim(display_name)) > 0),
    phone VARCHAR(15) NOT NULL CHECK (phone ~ '^(2547|2541)[0-9]{8}$'),
    email VARCHAR(254),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_subscribers_phone ON subscribers(phone);
CREATE TABLE IF NOT EXISTS subscriber_services (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    subscriber_id UUID NOT NULL REFERENCES subscribers(id) ON DELETE RESTRICT,
    service_reference VARCHAR(100) NOT NULL UNIQUE,
    access_type VARCHAR(20) NOT NULL CHECK (access_type IN ('HOTSPOT', 'PPPOE')),
    plan_id INTEGER NOT NULL REFERENCES pricing_plans(id) ON DELETE RESTRICT,
    -- This records an intended service; it does not represent live network status.
    status VARCHAR(20) NOT NULL DEFAULT 'DRAFT' CHECK (status = 'DRAFT'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_subscriber_services_subscriber ON subscriber_services(subscriber_id);
ALTER TABLE hotspot_users ADD COLUMN IF NOT EXISTS service_id UUID REFERENCES subscriber_services(id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS idx_hotspot_users_service ON hotspot_users(service_id) WHERE service_id IS NOT NULL;


CREATE TABLE IF NOT EXISTS network_access_servers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(100) NOT NULL UNIQUE,
    host VARCHAR(253) NOT NULL,
    port INTEGER NOT NULL DEFAULT 443 CHECK (port BETWEEN 1 AND 65535),
    api_username VARCHAR(100) NOT NULL,
    encrypted_password TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE subscriber_services DROP CONSTRAINT IF EXISTS subscriber_services_status_check;
ALTER TABLE subscriber_services ADD CONSTRAINT subscriber_services_status_check
    CHECK (status IN ('DRAFT', 'PROVISIONING', 'ACTIVE', 'SUSPEND_PENDING', 'SUSPENDED', 'ERROR'));
CREATE TABLE IF NOT EXISTS service_network_configs (
    service_id UUID PRIMARY KEY REFERENCES subscriber_services(id),
    nas_id UUID NOT NULL REFERENCES network_access_servers(id),
    username VARCHAR(64) NOT NULL,
    encrypted_password TEXT NOT NULL,
    profile_name VARCHAR(100) NOT NULL,
    expected_rate VARCHAR(50) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(nas_id, username)
);
CREATE TABLE IF NOT EXISTS service_network_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    service_id UUID NOT NULL REFERENCES subscriber_services(id),
    operation VARCHAR(20) NOT NULL CHECK (operation IN ('ENABLE', 'DISABLE')),
    -- The access state the job is moving towards. DISABLE is shared by manual
    -- holds and billing disconnects, so intent cannot be inferred from the
    -- operation alone.
    target_mode VARCHAR(12) CHECK (target_mode IS NULL OR target_mode IN ('PAID', 'RESTRICTED', 'HOLD', 'DISCONNECTED')),
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SUCCESS', 'FAILED')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_service_network_jobs_inflight ON service_network_jobs(service_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS idx_service_network_jobs_due ON service_network_jobs(next_attempt_at) WHERE status = 'PENDING';


ALTER TABLE network_access_servers ADD COLUMN IF NOT EXISTS radius_source_ip INET;
ALTER TABLE network_access_servers ADD COLUMN IF NOT EXISTS radius_enabled BOOLEAN NOT NULL DEFAULT FALSE;
CREATE UNIQUE INDEX IF NOT EXISTS idx_nas_radius_source ON network_access_servers(radius_source_ip) WHERE radius_source_ip IS NOT NULL;
ALTER TABLE service_network_configs ADD COLUMN IF NOT EXISTS auth_mode VARCHAR(10) NOT NULL DEFAULT 'LOCAL' CHECK (auth_mode IN ('LOCAL', 'RADIUS'));
CREATE TABLE IF NOT EXISTS radius_accounting_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    nas_id UUID NOT NULL REFERENCES network_access_servers(id),
    service_id UUID NOT NULL REFERENCES subscriber_services(id),
    fingerprint VARCHAR(64) NOT NULL,
    event JSONB NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(nas_id, fingerprint)
);
CREATE TABLE IF NOT EXISTS radius_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    nas_id UUID NOT NULL REFERENCES network_access_servers(id),
    service_id UUID NOT NULL REFERENCES subscriber_services(id),
    unique_session_id VARCHAR(128) NOT NULL,
    session_id VARCHAR(128) NOT NULL,
    username VARCHAR(64) NOT NULL,
    started_at TIMESTAMPTZ NOT NULL,
    last_event_at TIMESTAMPTZ NOT NULL,
    stopped_at TIMESTAMPTZ,
    session_seconds BIGINT NOT NULL DEFAULT 0 CHECK (session_seconds >= 0),
    input_bytes NUMERIC(20,0) NOT NULL DEFAULT 0 CHECK (input_bytes >= 0),
    output_bytes NUMERIC(20,0) NOT NULL DEFAULT 0 CHECK (output_bytes >= 0),
    framed_ip INET,
    UNIQUE(nas_id, unique_session_id)
);
CREATE INDEX IF NOT EXISTS idx_radius_sessions_service ON radius_sessions(service_id, last_event_at DESC);


ALTER TABLE service_network_configs ADD COLUMN IF NOT EXISTS max_sessions INTEGER NOT NULL DEFAULT 1 CHECK (max_sessions BETWEEN 1 AND 16);
CREATE TABLE IF NOT EXISTS radius_login_reservations (
    token UUID PRIMARY KEY,
    service_id UUID NOT NULL REFERENCES subscriber_services(id),
    nas_id UUID NOT NULL REFERENCES network_access_servers(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW() + interval '5 minutes',
    claimed_session_id VARCHAR(128),
    UNIQUE(nas_id, claimed_session_id)
);
CREATE INDEX IF NOT EXISTS idx_radius_reservations_service ON radius_login_reservations(service_id, expires_at) WHERE claimed_session_id IS NULL;
ALTER TABLE radius_sessions ADD COLUMN IF NOT EXISTS stop_source VARCHAR(30);


ALTER TABLE network_access_servers ADD COLUMN IF NOT EXISTS radius_reset_at TIMESTAMPTZ;
ALTER TABLE network_access_servers ADD COLUMN IF NOT EXISTS radius_accounting_state VARCHAR(10) NOT NULL DEFAULT 'UNKNOWN' CHECK (radius_accounting_state IN ('UNKNOWN', 'ON', 'OFF'));
ALTER TABLE radius_login_reservations ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
ALTER TABLE radius_sessions ADD COLUMN IF NOT EXISTS wire_unique_session_id VARCHAR(128);
ALTER TABLE radius_sessions ADD COLUMN IF NOT EXISTS admission_token UUID;
ALTER TABLE radius_sessions ADD COLUMN IF NOT EXISTS calling_station_id VARCHAR(128);
UPDATE radius_sessions SET wire_unique_session_id = unique_session_id WHERE wire_unique_session_id IS NULL;
UPDATE radius_sessions s SET admission_token = r.token FROM radius_login_reservations r
    WHERE s.nas_id = r.nas_id AND s.unique_session_id = r.claimed_session_id AND s.admission_token IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_radius_sessions_admission ON radius_sessions(nas_id, admission_token) WHERE admission_token IS NOT NULL;
CREATE TABLE IF NOT EXISTS radius_fraud_alerts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    service_id UUID NOT NULL REFERENCES subscriber_services(id),
    alert_type VARCHAR(30) NOT NULL CHECK (alert_type IN ('DEVICE_CONCURRENCY','IP_CONFLICT')),
    alert_key VARCHAR(64) NOT NULL,
    status VARCHAR(12) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','RESOLVED')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at TIMESTAMPTZ,
    resolved_by VARCHAR(100),
    resolution_reason TEXT,
    UNIQUE(service_id, alert_type, alert_key)
);
CREATE INDEX IF NOT EXISTS idx_radius_fraud_alerts_open ON radius_fraud_alerts(status, created_at DESC) WHERE status='OPEN';
CREATE TABLE IF NOT EXISTS radius_nas_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    nas_id UUID NOT NULL REFERENCES network_access_servers(id),
    fingerprint VARCHAR(64) NOT NULL,
    status VARCHAR(20) NOT NULL CHECK (status IN ('Accounting-On', 'Accounting-Off')),
    event_at TIMESTAMPTZ,
    outcome VARCHAR(10) NOT NULL CHECK (outcome IN ('APPLIED', 'IGNORED', 'REVIEW')),
    detail VARCHAR(300),
    sessions_closed INTEGER NOT NULL DEFAULT 0,
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(nas_id, fingerprint)
);

-- Immutable issued invoices. Payments are allocated in a separate future ledger.
CREATE TABLE IF NOT EXISTS billing_invoices (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    subscriber_id UUID NOT NULL REFERENCES subscribers(id),
    service_id UUID NOT NULL REFERENCES subscriber_services(id),
    request_key VARCHAR(100) NOT NULL UNIQUE,
    request_hash VARCHAR(64) NOT NULL,
    invoice_number BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
    currency VARCHAR(3) NOT NULL DEFAULT 'KES' CHECK (currency = 'KES'),
    description VARCHAR(500) NOT NULL,
    period_start DATE NOT NULL,
    period_end DATE NOT NULL CHECK (period_end > period_start),
    due_date DATE NOT NULL,
    subtotal_minor BIGINT NOT NULL CHECK (subtotal_minor > 0 AND subtotal_minor <= 999999999999),
    tax_bps INTEGER NOT NULL CHECK (tax_bps BETWEEN 0 AND 10000),
    tax_minor BIGINT NOT NULL CHECK (tax_minor = (subtotal_minor * tax_bps + 5000) / 10000),
    total_minor BIGINT NOT NULL CHECK (total_minor = subtotal_minor + tax_minor),
    issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(service_id, period_start, period_end)
);
CREATE INDEX IF NOT EXISTS idx_billing_invoices_subscriber ON billing_invoices(subscriber_id, issued_at DESC);
CREATE OR REPLACE FUNCTION protect_issued_invoice() RETURNS TRIGGER AS $$
BEGIN RAISE EXCEPTION 'Issued invoices are immutable'; END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_protect_issued_invoice ON billing_invoices;
CREATE TRIGGER trg_protect_issued_invoice BEFORE UPDATE OR DELETE ON billing_invoices
FOR EACH ROW EXECUTE FUNCTION protect_issued_invoice();

CREATE TABLE IF NOT EXISTS billing_receipts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    subscriber_id UUID NOT NULL REFERENCES subscribers(id),
    source VARCHAR(20) NOT NULL CHECK (source IN ('CASH_MANUAL', 'TRANSACTION')),
    external_reference VARCHAR(100) NOT NULL,
    transaction_id UUID UNIQUE REFERENCES transactions(id),
    amount_minor BIGINT NOT NULL CHECK (amount_minor > 0 AND amount_minor <= 999999999999),
    currency VARCHAR(3) NOT NULL DEFAULT 'KES' CHECK (currency = 'KES'),
    reason VARCHAR(1000) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(source, external_reference),
    CHECK ((source = 'TRANSACTION') = (transaction_id IS NOT NULL))
);
CREATE TABLE IF NOT EXISTS billing_allocations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    receipt_id UUID NOT NULL REFERENCES billing_receipts(id),
    invoice_id UUID NOT NULL REFERENCES billing_invoices(id),
    request_key VARCHAR(100) NOT NULL UNIQUE,
    amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
    reason VARCHAR(1000) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_billing_allocations_receipt ON billing_allocations(receipt_id);
CREATE INDEX IF NOT EXISTS idx_billing_allocations_invoice ON billing_allocations(invoice_id);
DROP TRIGGER IF EXISTS trg_protect_billing_receipt ON billing_receipts;
CREATE TRIGGER trg_protect_billing_receipt BEFORE UPDATE OR DELETE ON billing_receipts
FOR EACH ROW EXECUTE FUNCTION protect_issued_invoice();
DROP TRIGGER IF EXISTS trg_protect_billing_allocation ON billing_allocations;
CREATE TRIGGER trg_protect_billing_allocation BEFORE UPDATE OR DELETE ON billing_allocations
FOR EACH ROW EXECUTE FUNCTION protect_issued_invoice();

-- Compensating entries. A reversal never edits or deletes the original receipt
-- or allocation: it appends an immutable opposite entry that the balance views
-- subtract, so the audit trail keeps both the mistake and its correction.
CREATE TABLE IF NOT EXISTS billing_reversals (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 kind VARCHAR(10) NOT NULL CHECK (kind IN ('ALLOCATION','RECEIPT')),
 allocation_id UUID REFERENCES billing_allocations(id),
 receipt_id UUID NOT NULL REFERENCES billing_receipts(id),
 invoice_id UUID REFERENCES billing_invoices(id),
 request_key VARCHAR(100) NOT NULL UNIQUE,
 amount_minor BIGINT NOT NULL CHECK (amount_minor > 0 AND amount_minor <= 999999999999),
 reason VARCHAR(1000) NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 CHECK ((kind = 'ALLOCATION') = (allocation_id IS NOT NULL)),
 CHECK ((kind = 'ALLOCATION') = (invoice_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_billing_reversals_receipt ON billing_reversals(receipt_id);
CREATE INDEX IF NOT EXISTS idx_billing_reversals_invoice ON billing_reversals(invoice_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_reversals_allocation ON billing_reversals(allocation_id) WHERE allocation_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_reversals_receipt_once ON billing_reversals(receipt_id) WHERE kind = 'RECEIPT';
DROP TRIGGER IF EXISTS trg_protect_billing_reversal ON billing_reversals;
CREATE TRIGGER trg_protect_billing_reversal BEFORE UPDATE OR DELETE ON billing_reversals
FOR EACH ROW EXECUTE FUNCTION protect_issued_invoice();

-- Reversing an allocation frees receipt funds. Automatic allocation must not
-- immediately spend that money again on the same invoice, so the receipt is
-- paused for the automatic pass until an operator allocates it manually.
CREATE TABLE IF NOT EXISTS billing_receipt_auto_holds (
 receipt_id UUID PRIMARY KEY REFERENCES billing_receipts(id),
 reason VARCHAR(1000) NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Approved credits are append-only adjustments. The invoice itself is never
-- changed; the balance view subtracts every credit note from its outstanding
-- amount. Positive adjustments are issued as a new invoice instead.
CREATE TABLE IF NOT EXISTS billing_credit_notes (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 subscriber_id UUID NOT NULL REFERENCES subscribers(id),
 service_id UUID NOT NULL REFERENCES subscriber_services(id),
 invoice_id UUID NOT NULL REFERENCES billing_invoices(id),
 request_key VARCHAR(100) NOT NULL UNIQUE,
 request_hash VARCHAR(64) NOT NULL,
 category VARCHAR(20) NOT NULL CHECK (category IN ('GOODWILL','DISCOUNT','CORRECTION','WRITE_OFF')),
 amount_minor BIGINT NOT NULL CHECK (amount_minor > 0 AND amount_minor <= 999999999999),
 reason VARCHAR(1000) NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_billing_credit_notes_invoice ON billing_credit_notes(invoice_id);
CREATE INDEX IF NOT EXISTS idx_billing_credit_notes_subscriber ON billing_credit_notes(subscriber_id, created_at DESC);
DROP TRIGGER IF EXISTS trg_protect_billing_credit_note ON billing_credit_notes;
CREATE TRIGGER trg_protect_billing_credit_note BEFORE UPDATE OR DELETE ON billing_credit_notes
FOR EACH ROW EXECUTE FUNCTION protect_issued_invoice();

CREATE OR REPLACE VIEW billing_invoice_balances AS
SELECT i.*, (COALESCE(a.paid, 0) - COALESCE(x.reversed, 0))::bigint AS paid_minor,
    (i.total_minor - LEAST(COALESCE(a.paid, 0) - COALESCE(x.reversed, 0) + COALESCE(c.credited, 0), i.total_minor))::bigint AS outstanding_minor,
    CASE WHEN LEAST(COALESCE(a.paid, 0) - COALESCE(x.reversed, 0) + COALESCE(c.credited, 0), i.total_minor) = i.total_minor THEN 'PAID'
         WHEN LEAST(COALESCE(a.paid, 0) - COALESCE(x.reversed, 0) + COALESCE(c.credited, 0), i.total_minor) > 0 THEN 'PARTIAL' ELSE 'UNPAID' END AS payment_status,
    COALESCE(c.credited, 0)::bigint AS credited_minor
FROM billing_invoices i
LEFT JOIN (
    SELECT invoice_id, SUM(amount_minor) AS paid FROM billing_allocations GROUP BY invoice_id
) a ON a.invoice_id = i.id
LEFT JOIN (
    SELECT invoice_id, SUM(amount_minor) AS reversed FROM billing_reversals WHERE kind = 'ALLOCATION' GROUP BY invoice_id
) x ON x.invoice_id = i.id
LEFT JOIN (
    SELECT invoice_id, SUM(amount_minor) AS credited FROM billing_credit_notes GROUP BY invoice_id
) c ON c.invoice_id = i.id;
ALTER TABLE billing_receipts ADD COLUMN IF NOT EXISTS target_invoice_id UUID REFERENCES billing_invoices(id);
CREATE OR REPLACE VIEW billing_receipt_balances AS
SELECT r.id, r.subscriber_id, r.source, r.external_reference, r.transaction_id, r.amount_minor, r.currency, r.reason, r.created_at,
    (COALESCE(a.allocated, 0) - COALESCE(v.allocated_reversed, 0))::bigint AS allocated_minor,
    (r.amount_minor - COALESCE(a.allocated, 0) + COALESCE(v.allocated_reversed, 0) - COALESCE(v.receipt_reversed, 0))::bigint AS unallocated_minor,
    r.target_invoice_id,
    (COALESCE(v.allocated_reversed, 0) + COALESCE(v.receipt_reversed, 0))::bigint AS reversed_minor,
    (v.receipt_reversed IS NOT NULL) AS receipt_reversed
FROM billing_receipts r
LEFT JOIN (
    SELECT receipt_id, SUM(amount_minor) AS allocated FROM billing_allocations GROUP BY receipt_id
) a ON a.receipt_id = r.id
LEFT JOIN (
    SELECT receipt_id,
        SUM(amount_minor) FILTER (WHERE kind = 'ALLOCATION') AS allocated_reversed,
        SUM(amount_minor) FILTER (WHERE kind = 'RECEIPT') AS receipt_reversed
    FROM billing_reversals GROUP BY receipt_id
) v ON v.receipt_id = r.id;

-- Permanent PayBill identifiers are service-specific and never reassigned.
ALTER TABLE subscriber_services ADD COLUMN IF NOT EXISTS billing_account VARCHAR(20)
 DEFAULT ('P' || upper(substr(replace(gen_random_uuid()::text,'-',''),1,16)));
UPDATE subscriber_services SET billing_account='P'||upper(substr(replace(gen_random_uuid()::text,'-',''),1,16)) WHERE billing_account IS NULL;
ALTER TABLE subscriber_services ALTER COLUMN billing_account SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_service_billing_account ON subscriber_services(billing_account);
CREATE OR REPLACE FUNCTION protect_billing_account() RETURNS TRIGGER AS $$
BEGIN IF NEW.billing_account IS DISTINCT FROM OLD.billing_account THEN RAISE EXCEPTION 'Billing account is permanent'; END IF; RETURN NEW; END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_service_billing_account ON subscriber_services;
CREATE TRIGGER trg_service_billing_account BEFORE UPDATE ON subscriber_services FOR EACH ROW EXECUTE FUNCTION protect_billing_account();

CREATE TABLE IF NOT EXISTS mpesa_c2b_payments (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 receipt_number VARCHAR(30) NOT NULL UNIQUE,
 shortcode VARCHAR(20) NOT NULL,
 account_reference VARCHAR(100) NOT NULL,
 amount_minor BIGINT NOT NULL CHECK(amount_minor>0 AND amount_minor<=999999999999),
 service_id UUID REFERENCES subscriber_services(id),
 receipt_id UUID UNIQUE REFERENCES billing_receipts(id),
 status VARCHAR(12) NOT NULL CHECK(status IN ('MATCHED','REVIEW')),
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE billing_receipts DROP CONSTRAINT IF EXISTS billing_receipts_source_check;
ALTER TABLE billing_receipts ADD CONSTRAINT billing_receipts_source_check CHECK(source IN ('CASH_MANUAL','TRANSACTION','MPESA_C2B'));

-- Automation is opt-in; existing services retain their existing access policy.
CREATE TABLE IF NOT EXISTS service_billing_policies (
 service_id UUID PRIMARY KEY REFERENCES subscriber_services(id),
 enabled BOOLEAN NOT NULL DEFAULT FALSE,
 cycle_days INTEGER NOT NULL CHECK(cycle_days BETWEEN 1 AND 366),
 tax_bps INTEGER NOT NULL CHECK(tax_bps BETWEEN 0 AND 10000),
 restricted_profile VARCHAR(100) NOT NULL CHECK(length(trim(restricted_profile))>0),
 restricted_rate VARCHAR(50) NOT NULL CHECK(restricted_rate ~ '^[0-9]+[kKmMgG]?/[0-9]+[kKmMgG]?$'),
 depletion_action VARCHAR(10) NOT NULL DEFAULT 'RESTRICT' CHECK(depletion_action IN ('RESTRICT','DISCONNECT')),
 manual_hold BOOLEAN NOT NULL DEFAULT FALSE,
 applied_mode VARCHAR(12) NOT NULL DEFAULT 'UNKNOWN' CHECK(applied_mode IN ('UNKNOWN','PAID','RESTRICTED','HOLD','DISCONNECTED')),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE service_network_jobs DROP CONSTRAINT IF EXISTS service_network_jobs_operation_check;
ALTER TABLE service_network_jobs ADD CONSTRAINT service_network_jobs_operation_check CHECK(operation IN ('ENABLE','DISABLE','RESTRICT'));

ALTER TABLE transactions ADD COLUMN IF NOT EXISTS service_id UUID REFERENCES subscriber_services(id);

-- Shared receipt ownership prevents STK and PayBill callbacks spending one M-Pesa receipt twice.
CREATE TABLE IF NOT EXISTS mpesa_receipt_claims (
 receipt_number VARCHAR(100) PRIMARY KEY,
 channel VARCHAR(8) NOT NULL CHECK(channel IN ('STK','C2B')),
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO mpesa_receipt_claims(receipt_number,channel)
 SELECT receipt_reference,'STK' FROM transactions WHERE provider='MPESA_DARAJA' AND status='SUCCESS' AND receipt_reference IS NOT NULL
 ON CONFLICT(receipt_number) DO NOTHING;

-- Snapshot purchased Hotspot limits rather than re-reading an edited plan on retry.
ALTER TABLE hotspot_users ADD COLUMN IF NOT EXISTS purchased_duration_mins INTEGER;
ALTER TABLE hotspot_users ADD COLUMN IF NOT EXISTS purchased_data_cap_bytes BIGINT;

-- Short decimal accounts are easier to enter in the M-Pesa menu. Existing account numbers remain permanent.
CREATE SEQUENCE IF NOT EXISTS service_billing_account_seq MINVALUE 1 MAXVALUE 9999999999;
ALTER TABLE subscriber_services ALTER COLUMN billing_account SET DEFAULT ('P'||lpad(nextval('service_billing_account_seq')::text,10,'0'));

ALTER TABLE transactions ADD COLUMN IF NOT EXISTS billing_invoice_id UUID REFERENCES billing_invoices(id);
ALTER TABLE billing_receipts ADD COLUMN IF NOT EXISTS target_invoice_id UUID REFERENCES billing_invoices(id);

ALTER TABLE service_billing_policies ADD COLUMN IF NOT EXISTS admin_disabled BOOLEAN NOT NULL DEFAULT FALSE;

-- Depletion policy: restrict to the renewal profile (default) or fully disable
-- the PPPoE secret. A full disconnect removes access to the renewal portal, so
-- it is opt-in per service.
ALTER TABLE service_billing_policies ADD COLUMN IF NOT EXISTS depletion_action VARCHAR(10) NOT NULL DEFAULT 'RESTRICT';
ALTER TABLE service_billing_policies DROP CONSTRAINT IF EXISTS service_billing_policies_depletion_action_check;
ALTER TABLE service_billing_policies ADD CONSTRAINT service_billing_policies_depletion_action_check CHECK(depletion_action IN ('RESTRICT','DISCONNECT'));
ALTER TABLE service_billing_policies DROP CONSTRAINT IF EXISTS service_billing_policies_applied_mode_check;
ALTER TABLE service_billing_policies ADD CONSTRAINT service_billing_policies_applied_mode_check CHECK(applied_mode IN ('UNKNOWN','PAID','RESTRICTED','HOLD','DISCONNECTED'));

-- Persist the intended access state because DISABLE serves both holds and
-- billing disconnects. Existing pending jobs keep NULL and the worker falls
-- back to the operation mapping.
ALTER TABLE service_network_jobs ADD COLUMN IF NOT EXISTS target_mode VARCHAR(12);
ALTER TABLE service_network_jobs DROP CONSTRAINT IF EXISTS service_network_jobs_target_mode_check;
ALTER TABLE service_network_jobs ADD CONSTRAINT service_network_jobs_target_mode_check CHECK(target_mode IS NULL OR target_mode IN ('PAID','RESTRICTED','HOLD','DISCONNECTED'));

CREATE TABLE IF NOT EXISTS billing_dunning_notices (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 invoice_id UUID NOT NULL REFERENCES billing_invoices(id),
 service_id UUID NOT NULL REFERENCES subscriber_services(id),
 stage VARCHAR(12) NOT NULL CHECK (stage IN ('GRACE', 'DUE_SOON', 'OVERDUE')),
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 UNIQUE (invoice_id, stage)
);
CREATE INDEX IF NOT EXISTS idx_billing_dunning_notices_service ON billing_dunning_notices(service_id, created_at DESC);

-- Subscriber-facing message outbox. One row per intended SMS notice, queued
-- only while an SMS gateway is enabled. Delivery is best-effort and separate
-- from the financial transaction that created it; the invoice or dunning
-- notice is authoritative even if the message later fails.
CREATE TABLE IF NOT EXISTS subscriber_notifications (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 subscriber_id UUID NOT NULL REFERENCES subscribers(id),
 service_id UUID REFERENCES subscriber_services(id),
 invoice_id UUID REFERENCES billing_invoices(id),
 kind VARCHAR(16) NOT NULL CHECK (kind IN ('INVOICE_ISSUED','DUE_SOON','OVERDUE')),
 channel VARCHAR(8) NOT NULL DEFAULT 'SMS' CHECK (channel = 'SMS'),
 recipient VARCHAR(15) NOT NULL CHECK (recipient ~ '^(2547|2541)[0-9]{8}$'),
 body VARCHAR(480) NOT NULL CHECK (length(body) > 0),
 request_key VARCHAR(100) NOT NULL UNIQUE,
 status VARCHAR(12) NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED','PROCESSING','SENT','FAILED','CANCELLED')),
 attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
 provider_reference VARCHAR(200),
 error_message VARCHAR(200),
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 sent_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_subscriber_notifications_queue ON subscriber_notifications(created_at) WHERE status = 'QUEUED';
CREATE INDEX IF NOT EXISTS idx_subscriber_notifications_subscriber ON subscriber_notifications(subscriber_id, created_at DESC);

-- ---------------------------------------------------------------------
-- Record lifecycle: operational and configuration records can be archived
-- or physically removed when they have no history. Financial rows and audit
-- entries are never given these columns and remain immutable.
-- ---------------------------------------------------------------------
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
ALTER TABLE subscriber_services ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
ALTER TABLE pricing_plans ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
ALTER TABLE network_access_servers ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
ALTER TABLE hotspot_users ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;
ALTER TABLE hotspot_users ADD COLUMN IF NOT EXISTS revoke_reason VARCHAR(1000);
ALTER TABLE subscriber_notifications ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
ALTER TABLE subscriber_notifications ADD COLUMN IF NOT EXISTS cancel_reason VARCHAR(1000);

CREATE INDEX IF NOT EXISTS idx_subscribers_active ON subscribers(created_at DESC, id) WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_subscriber_services_active ON subscriber_services(subscriber_id, created_at) WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_pricing_plans_archived ON pricing_plans(id) WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_nas_active ON network_access_servers(name) WHERE archived_at IS NULL;
