CREATE TABLE statement_expense (
  transaction_id text PRIMARY KEY REFERENCES statement_transaction(id),
  company_id text NOT NULL REFERENCES company(id),
  evidence_hash text NOT NULL,
  category text NOT NULL,
  currency text NOT NULL CHECK (currency IN ('GBP', 'EUR', 'USD')),
  minor_units text NOT NULL CHECK (minor_units ~ '^[1-9][0-9]*$'),
  expense_date date NOT NULL,
  description text NOT NULL,
  approved_by text NOT NULL REFERENCES "user"(id),
  approved_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX statement_expense_company_date_idx ON statement_expense(company_id, expense_date);
