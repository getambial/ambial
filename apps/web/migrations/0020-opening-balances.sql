CREATE TABLE company_opening_balance (
  id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id),
  account_kind text NOT NULL CHECK (account_kind IN ('wallet', 'director-loan')),
  provider text,
  account text,
  payer_user_id text REFERENCES "user"(id),
  currency text NOT NULL CHECK (currency IN ('GBP', 'EUR', 'USD')),
  minor_units bigint NOT NULL,
  as_of_date date NOT NULL,
  recorded_by text NOT NULL REFERENCES "user"(id),
  recorded_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (
    (account_kind = 'wallet' AND provider IS NOT NULL AND btrim(provider) <> '' AND account IS NOT NULL AND btrim(account) <> '' AND payer_user_id IS NULL)
    OR (account_kind = 'director-loan' AND provider IS NULL AND account IS NULL AND payer_user_id IS NOT NULL)
  )
);

CREATE UNIQUE INDEX company_opening_wallet_idx
ON company_opening_balance(company_id, provider, account, currency)
WHERE account_kind = 'wallet';

CREATE UNIQUE INDEX company_opening_director_idx
ON company_opening_balance(company_id, payer_user_id, currency)
WHERE account_kind = 'director-loan';

CREATE INDEX company_opening_balance_company_date_idx
ON company_opening_balance(company_id, as_of_date);
