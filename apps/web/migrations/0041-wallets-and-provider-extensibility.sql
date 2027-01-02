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
  account_name text NOT NULL CHECK (btrim(account_name) <> ''),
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
    -- Preserve pre-0041 opening balances with legacy non-slug provider labels without failing upgrade;
    -- statement and balance-sheet queries fall back cleanly via LEFT JOIN wallet_source.
    AND provider ~ '^[a-z0-9]+(-[a-z0-9]+)*$'
    AND char_length(provider) <= 64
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
  SELECT wallet_id, company_id, left(btrim(account_name), 120), currency
  FROM prepared
  ON CONFLICT (id) DO NOTHING
  RETURNING id
)
INSERT INTO wallet_source (company_id, wallet_id, provider, account_name, currency)
SELECT company_id, wallet_id, provider, account_name, currency
FROM prepared
ON CONFLICT (company_id, provider, account_name, currency) DO NOTHING;

-- Reconcile completed pre-0041 wallet opening-balance operation fingerprints to canonical
-- walletId identity so identical in-flight retries succeed after upgrading to 0041 while
-- preserving revision, amount, date, and wallet checks (legacy non-slug providers retain
-- their original provider/account fingerprint).
UPDATE company_opening_balance_operation op
SET request_fingerprint =
  (op.request_fingerprint - 'provider' - 'account')
  || jsonb_build_object('walletId', ws.wallet_id)
FROM wallet_source ws
WHERE op.request_fingerprint->>'accountKind' = 'wallet'
  AND op.request_fingerprint ? 'provider'
  AND op.request_fingerprint ? 'account'
  AND NOT (op.request_fingerprint ? 'walletId')
  AND ws.company_id = op.company_id
  AND ws.provider = op.request_fingerprint->>'provider'
  AND ws.account_name = op.request_fingerprint->>'account'
  AND ws.currency = op.request_fingerprint->>'currency';

-- 4. Preserve historical active intervals for synced bank accounts across removal and rediscovery
--    so historical Balance Sheet coverage on dates inside a removal gap is never rewritten.
ALTER TABLE bank_connection_account
  ADD COLUMN IF NOT EXISTS last_discovered_at timestamptz;

UPDATE bank_connection_account
SET last_discovered_at = created_at
WHERE last_discovered_at IS NULL;

CREATE TABLE bank_connection_account_period (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id text NOT NULL,
  account_id text NOT NULL,
  active_from timestamptz NOT NULL,
  active_until timestamptz,
  CHECK (active_until IS NULL OR active_until >= active_from),
  FOREIGN KEY (company_id, account_id) REFERENCES bank_connection_account(company_id, id) ON DELETE CASCADE
);

CREATE INDEX bank_connection_account_period_lookup_idx
  ON bank_connection_account_period(company_id, account_id, active_from);

INSERT INTO bank_connection_account_period (company_id, account_id, active_from, active_until)
SELECT company_id, id, created_at, removed_at
FROM bank_connection_account;

CREATE OR REPLACE FUNCTION record_bank_connection_account_period()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  reopen_at timestamptz;
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO bank_connection_account_period (company_id, account_id, active_from, active_until)
    VALUES (NEW.company_id, NEW.id, NEW.created_at, NEW.removed_at);
    RETURN NEW;
  END IF;

  IF OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL THEN
    UPDATE bank_connection_account_period
    SET active_until = greatest(active_from, NEW.removed_at)
    WHERE company_id = NEW.company_id
      AND account_id = NEW.id
      AND active_until IS NULL;
  ELSIF OLD.removed_at IS NOT NULL AND NEW.removed_at IS NULL THEN
    reopen_at := CASE
      WHEN NEW.last_discovered_at IS NOT NULL
        AND NEW.last_discovered_at IS DISTINCT FROM OLD.last_discovered_at
        AND NEW.last_discovered_at >= OLD.removed_at
      THEN NEW.last_discovered_at
      ELSE greatest(OLD.removed_at, CURRENT_TIMESTAMP)
    END;
    INSERT INTO bank_connection_account_period (company_id, account_id, active_from, active_until)
    VALUES (NEW.company_id, NEW.id, reopen_at, NULL);
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER bank_connection_account_period_sync
AFTER INSERT OR UPDATE OF removed_at ON bank_connection_account
FOR EACH ROW
EXECUTE FUNCTION record_bank_connection_account_period();
