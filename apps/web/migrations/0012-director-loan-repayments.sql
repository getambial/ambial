CREATE TABLE director_loan_repayment (
  transaction_id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id),
  evidence_hash text NOT NULL,
  currency text NOT NULL CHECK (currency IN ('GBP', 'EUR', 'USD')),
  minor_units numeric NOT NULL CHECK (minor_units > 0 AND scale(minor_units) = 0),
  expected_before_minor_units numeric NOT NULL CHECK (
    expected_before_minor_units >= minor_units AND scale(expected_before_minor_units) = 0
  ),
  lender_user_id text NOT NULL REFERENCES "user"(id),
  approved_by text NOT NULL REFERENCES "user"(id),
  approved_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (company_id, transaction_id) REFERENCES statement_transaction(company_id, id)
);
CREATE INDEX director_loan_repayment_company_idx ON director_loan_repayment(company_id);
