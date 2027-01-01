-- Widen provider/connector CHECK constraints to canonical lowercase slugs so adding new
-- bank connectors or statement importers never requires rewriting schema constraints, and
-- introduce company-scoped durable wallet identities (`wallet` + `wallet_source`).

-- 1. Widen provider / connector_id CHECK constraints across statement and bank-sync tables.
ALTER TABLE statement_transaction
  DROP CONSTRAINT IF EXISTS statement_transaction_provider_check;
ALTER TABLE statement_transaction
  ADD CONSTRAINT statement_transaction_provider_check
  CHECK (provider ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(provider) <= 64);

ALTER TABLE bank_connection
  DROP CONSTRAINT IF EXISTS bank_connection_connector_id_check;
ALTER TABLE bank_connection
  ADD CONSTRAINT bank_connection_connector_id_check
  CHECK (connector_id ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(connector_id) <= 64);

ALTER TABLE bank_account_balance_observation
  DROP CONSTRAINT IF EXISTS bank_account_balance_observation_provider_check;
ALTER TABLE bank_account_balance_observation
  ADD CONSTRAINT bank_account_balance_observation_provider_check
  CHECK (provider ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(provider) <= 64);

ALTER TABLE bank_oauth_state
  DROP CONSTRAINT IF EXISTS bank_oauth_state_connector_id_check;
ALTER TABLE bank_oauth_state
  ADD CONSTRAINT bank_oauth_state_connector_id_check
  CHECK (connector_id ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(connector_id) <= 64);

-- 2. Company-scoped durable wallet identity and source mappings.
-- The composite FK (company_id, wallet_id, currency) guarantees both company isolation and
-- strict single-currency integrity across every mapped CSV or bank-sync source.
CREATE TABLE wallet (
  id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 120),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  archived boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (company_id, id),
  UNIQUE (company_id, id, currency)
);

CREATE INDEX wallet_company_idx ON wallet(company_id, currency, name);

CREATE TABLE wallet_source (
  company_id text NOT NULL,
  wallet_id text NOT NULL,
  provider text NOT NULL CHECK (provider ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(provider) <= 64),
  account_name text NOT NULL CHECK (btrim(account_name) <> '' AND char_length(account_name) <= 120),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (company_id, provider, account_name, currency),
  FOREIGN KEY (company_id, wallet_id, currency) REFERENCES wallet(company_id, id, currency) ON DELETE CASCADE
);

CREATE INDEX wallet_source_wallet_idx ON wallet_source(company_id, wallet_id);

-- 3. Backfill durable wallets for any existing imported statements, wallet opening balances,
--    and synced bank-transaction accounts/observations.
WITH distinct_sources AS (
  SELECT company_id, provider, account AS account_name, currency
  FROM statement_transaction
  UNION
  SELECT company_id, provider, account AS account_name, currency
  FROM company_opening_balance
  WHERE account_kind = 'wallet'
    AND provider IS NOT NULL
    AND account IS NOT NULL
  UNION
  SELECT o.company_id, o.provider, o.account_name, o.currency
  FROM bank_account_balance_observation o
  JOIN bank_connection_account a ON a.company_id = o.company_id AND a.id = o.account_id
  JOIN bank_connection c ON c.company_id = a.company_id AND c.id = a.connection_id
  WHERE c.connector_id <> 'stripe'
  UNION
  SELECT a.company_id, c.connector_id AS provider, a.account_name, a.currency
  FROM bank_connection_account a
  JOIN bank_connection c ON c.company_id = a.company_id AND c.id = a.connection_id
  WHERE c.connector_id <> 'stripe'
),
prepared AS (
  SELECT
    company_id,
    provider,
    account_name,
    currency,
    'wal_' || md5(company_id || E'\x1f' || provider || E'\x1f' || account_name || E'\x1f' || currency) AS wallet_id
  FROM distinct_sources
),
inserted_wallets AS (
  INSERT INTO wallet (id, company_id, name, currency)
  SELECT wallet_id, company_id, account_name, currency
  FROM prepared
  ON CONFLICT (id) DO NOTHING
  RETURNING id
)
INSERT INTO wallet_source (company_id, wallet_id, provider, account_name, currency)
SELECT company_id, wallet_id, provider, account_name, currency
FROM prepared
ON CONFLICT (company_id, provider, account_name, currency) DO NOTHING;
