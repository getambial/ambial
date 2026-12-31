-- Single-use server-side OAuth state records for Open Banking authorization and consent renewal.
-- Bound to (company_id, user_id, connector_id, optional connection_id) so callback consumption
-- verifies user identity, company membership, expiry and single-use atomicity.
CREATE TABLE bank_oauth_state (
  state_hash text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  connector_id text NOT NULL CHECK (connector_id IN ('enable-banking')),
  connection_id text,
  expected_credentials_revision integer CHECK (expected_credentials_revision IS NULL OR expected_credentials_revision >= 1),
  institution_id text NOT NULL CHECK (btrim(institution_id) <> '' AND char_length(institution_id) <= 200),
  country_code text NOT NULL CHECK (country_code ~ '^[A-Z]{2}$'),
  psu_type text NOT NULL CHECK (psu_type IN ('business', 'personal')),
  display_name text CHECK (display_name IS NULL OR (btrim(display_name) <> '' AND char_length(display_name) <= 120)),
  initial_sync_days integer NOT NULL DEFAULT 90 CHECK (initial_sync_days BETWEEN 1 AND 365),
  maximum_consent_validity_seconds integer CHECK (maximum_consent_validity_seconds IS NULL OR maximum_consent_validity_seconds >= 3600),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (company_id, connection_id) REFERENCES bank_connection(company_id, id) ON DELETE CASCADE
);

CREATE INDEX bank_oauth_state_expires_idx ON bank_oauth_state(expires_at);
CREATE INDEX bank_oauth_state_company_idx ON bank_oauth_state(company_id, user_id);

-- Resumable backfill watermark so paginated multi-run backfills advance cleanly past the 14-day overlap window.
ALTER TABLE bank_connection_account
  ADD COLUMN backfill_resume_date date;
