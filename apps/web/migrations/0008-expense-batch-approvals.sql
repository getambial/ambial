CREATE TABLE statement_expense_batch_approval (
  company_id text NOT NULL REFERENCES company(id),
  approved_by text NOT NULL REFERENCES "user"(id),
  approval_id text NOT NULL CHECK (btrim(approval_id) <> ''),
  confirmation jsonb NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (company_id, approved_by, approval_id)
);
