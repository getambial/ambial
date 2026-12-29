CREATE TABLE personal_expense_reversal (
  company_id text NOT NULL REFERENCES company(id),
  expense_id text NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 1000),
  reversed_by text NOT NULL REFERENCES "user"(id),
  reversed_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (company_id, expense_id),
  FOREIGN KEY (company_id, expense_id) REFERENCES personal_expense(company_id, id)
);
