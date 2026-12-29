CREATE TABLE statement_transaction (
  id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id),
  provider text NOT NULL CHECK (provider = 'revolut'),
  account text NOT NULL,
  currency text NOT NULL CHECK (currency IN ('GBP', 'EUR', 'USD')),
  source_id text NOT NULL,
  completed_date date NOT NULL,
  row_number integer NOT NULL CHECK (row_number > 0),
  evidence jsonb NOT NULL,
  evidence_hash text NOT NULL,
  source_file_hash text NOT NULL,
  imported_by text NOT NULL REFERENCES "user"(id),
  imported_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (company_id, provider, account, currency, source_id)
);
CREATE INDEX statement_transaction_company_date_idx ON statement_transaction(company_id, completed_date DESC);
