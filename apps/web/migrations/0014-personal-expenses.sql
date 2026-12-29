CREATE TABLE personal_expense (
  id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id),
  paid_by text NOT NULL REFERENCES "user"(id),
  approval_id text NOT NULL,
  approval_hash text NOT NULL,
  supplier text NOT NULL CHECK (length(supplier) BETWEEN 1 AND 200),
  expense_date date NOT NULL,
  currency text NOT NULL CHECK (currency IN ('GBP', 'EUR', 'USD')),
  minor_units numeric NOT NULL CHECK (minor_units > 0 AND scale(minor_units) = 0),
  category text NOT NULL,
  purpose text NOT NULL CHECK (length(purpose) BETWEEN 1 AND 1000),
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (company_id, id),
  UNIQUE (company_id, paid_by, approval_id),
  FOREIGN KEY (company_id, category) REFERENCES company_expense_category(company_id, id)
);
CREATE INDEX personal_expense_company_date_idx ON personal_expense(company_id, expense_date DESC);
CREATE INDEX personal_expense_lender_idx ON personal_expense(company_id, paid_by, currency, expense_date);

ALTER TABLE receipt
  ADD COLUMN personal_expense_id text,
  ADD CONSTRAINT receipt_personal_expense_fk FOREIGN KEY (company_id, personal_expense_id) REFERENCES personal_expense(company_id, id),
  ADD CONSTRAINT receipt_one_target CHECK (num_nonnulls(transaction_id, personal_expense_id) <= 1);
CREATE INDEX receipt_personal_expense_idx ON receipt(company_id, personal_expense_id);

ALTER TABLE receipt_link_event
  ADD COLUMN previous_personal_expense_id text REFERENCES personal_expense(id),
  ADD COLUMN personal_expense_id text REFERENCES personal_expense(id);
