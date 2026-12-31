-- Widen statement_transaction.provider to support connected bank sync providers alongside CSV/Revolut imports.
ALTER TABLE statement_transaction
  DROP CONSTRAINT IF EXISTS statement_transaction_provider_check;

ALTER TABLE statement_transaction
  ADD CONSTRAINT statement_transaction_provider_check
  CHECK (provider IN ('revolut', 'csv', 'starling', 'enable-banking'));

-- Connected bank and payment feeds with AES-256-GCM encrypted credentials and scheduling metadata.
-- Disconnecting tombstones the connection (wiping encrypted credentials while preserving audit runs and balance history).
CREATE TABLE bank_connection (
  id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  connector_id text NOT NULL CHECK (connector_id IN ('starling', 'stripe', 'enable-banking')),
  display_name text NOT NULL CHECK (btrim(display_name) <> '' AND char_length(display_name) <= 120),
  auth_kind text NOT NULL CHECK (auth_kind IN ('token', 'oauth')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'needs-reauth', 'error', 'disconnected')),
  credentials_encrypted text,
  credentials_iv text,
  credentials_tag text,
  credentials_key_version smallint NOT NULL DEFAULT 1 CHECK (credentials_key_version >= 1),
  credentials_revision integer NOT NULL DEFAULT 1 CHECK (credentials_revision >= 1),
  sync_generation integer NOT NULL DEFAULT 1 CHECK (sync_generation >= 1),
  provider_principal_id text,
  initial_sync_days integer NOT NULL DEFAULT 90 CHECK (initial_sync_days BETWEEN 1 AND 365),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  consent_expires_at timestamptz,
  sync_interval_minutes integer NOT NULL DEFAULT 60 CHECK (sync_interval_minutes BETWEEN 5 AND 1440),
  last_synced_at timestamptz,
  last_error text,
  consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  next_sync_at timestamptz,
  lease_token text,
  lease_expires_at timestamptz,
  disconnected_at timestamptz,
  created_by text NOT NULL REFERENCES "user"(id),
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (company_id, id),
  CHECK (
    (status = 'disconnected' AND credentials_encrypted IS NULL AND credentials_iv IS NULL AND credentials_tag IS NULL)
    OR (status <> 'disconnected' AND credentials_encrypted IS NOT NULL AND credentials_iv IS NOT NULL AND credentials_tag IS NOT NULL)
  )
);

CREATE INDEX bank_connection_company_idx ON bank_connection(company_id, created_at DESC);
CREATE INDEX bank_connection_due_idx ON bank_connection(next_sync_at) WHERE status = 'active';

-- Individual accounts/wallets discovered under a bank connection.
-- `account_name` is assigned once per (company, provider, external_account_id) and kept stable as wallet identity.
CREATE TABLE bank_connection_account (
  id text PRIMARY KEY,
  connection_id text NOT NULL,
  company_id text NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  external_account_id text NOT NULL,
  external_sub_id text,
  account_name text NOT NULL CHECK (btrim(account_name) <> '' AND char_length(account_name) <= 120),
  currency text NOT NULL CHECK (currency IN ('GBP', 'EUR', 'USD')),
  sync_enabled boolean NOT NULL DEFAULT true,
  history_start_date date,
  cursor_date date,
  unresolved_from_date date,
  latest_balance_minor_units bigint,
  latest_balance_at timestamptz,
  removed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (connection_id, external_account_id),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, connection_id) REFERENCES bank_connection(company_id, id) ON DELETE CASCADE
);

CREATE INDEX bank_connection_account_company_idx ON bank_connection_account(company_id, connection_id);

-- Append-only dated balance observations preserved across subsequent syncs and disconnections
-- so historical Balance Sheet and cash valuations remain reproducible.
CREATE TABLE bank_account_balance_observation (
  id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  account_id text NOT NULL,
  provider text NOT NULL CHECK (provider IN ('starling', 'stripe', 'enable-banking')),
  account_name text NOT NULL CHECK (btrim(account_name) <> '' AND char_length(account_name) <= 120),
  currency text NOT NULL CHECK (currency IN ('GBP', 'EUR', 'USD')),
  balance_minor_units bigint NOT NULL,
  observed_date date NOT NULL,
  observed_at timestamptz NOT NULL,
  FOREIGN KEY (company_id, account_id) REFERENCES bank_connection_account(company_id, id) ON DELETE CASCADE
);

CREATE INDEX bank_account_balance_obs_lookup_idx
  ON bank_account_balance_observation(company_id, provider, account_name, currency, observed_date DESC, observed_at DESC);

-- Append-only sync run history for auditability and diagnostics.
CREATE TABLE bank_sync_run (
  id text PRIMARY KEY,
  connection_id text NOT NULL,
  company_id text NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  trigger_kind text NOT NULL CHECK (trigger_kind IN ('manual', 'scheduled', 'initial')),
  triggered_by text REFERENCES "user"(id),
  status text NOT NULL CHECK (status IN ('succeeded', 'partial', 'failed')),
  imported_count integer NOT NULL DEFAULT 0 CHECK (imported_count >= 0),
  duplicate_count integer NOT NULL DEFAULT 0 CHECK (duplicate_count >= 0),
  skipped_locked_count integer NOT NULL DEFAULT 0 CHECK (skipped_locked_count >= 0),
  error_message text,
  started_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (company_id, connection_id) REFERENCES bank_connection(company_id, id) ON DELETE CASCADE
);

CREATE INDEX bank_sync_run_connection_idx ON bank_sync_run(connection_id, started_at DESC);
