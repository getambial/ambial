CREATE TABLE statement_expense_category_approval (
  company_id text NOT NULL REFERENCES company(id),
  approved_by text NOT NULL REFERENCES "user"(id),
  approval_id text NOT NULL CHECK (btrim(approval_id) <> ''),
  confirmation jsonb NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (company_id, approved_by, approval_id)
);

CREATE UNIQUE INDEX statement_expense_company_transaction_idx
ON statement_expense(company_id, transaction_id);

CREATE TABLE statement_expense_category_change (
  company_id text NOT NULL REFERENCES company(id),
  transaction_id text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  from_category text NOT NULL,
  from_category_name text NOT NULL,
  to_category text NOT NULL,
  to_category_name text NOT NULL,
  changed_by text NOT NULL REFERENCES "user"(id),
  changed_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  approval_id text NOT NULL,
  PRIMARY KEY (company_id, transaction_id, revision),
  CHECK (from_category <> to_category),
  FOREIGN KEY (company_id, transaction_id) REFERENCES statement_expense(company_id, transaction_id),
  FOREIGN KEY (company_id, from_category) REFERENCES company_expense_category(company_id, id),
  FOREIGN KEY (company_id, to_category) REFERENCES company_expense_category(company_id, id),
  FOREIGN KEY (company_id, changed_by, approval_id)
    REFERENCES statement_expense_category_approval(company_id, approved_by, approval_id)
);

CREATE FUNCTION prevent_expense_category_history_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Expense category history is immutable';
END;
$$;
CREATE TRIGGER statement_expense_category_change_immutable
BEFORE UPDATE OR DELETE ON statement_expense_category_change
FOR EACH ROW EXECUTE FUNCTION prevent_expense_category_history_mutation();
CREATE TRIGGER statement_expense_category_approval_immutable
BEFORE UPDATE OR DELETE ON statement_expense_category_approval
FOR EACH ROW EXECUTE FUNCTION prevent_expense_category_history_mutation();

CREATE VIEW current_statement_expense AS
SELECT e.transaction_id, e.company_id, e.evidence_hash,
  COALESCE(h.to_category, e.category) AS category,
  e.currency, e.minor_units, e.expense_date, e.description,
  e.approved_by, e.approved_at, e.expense_description,
  e.category AS original_category,
  COALESCE(h.revision, 0) AS category_revision
FROM statement_expense e
LEFT JOIN LATERAL (
  SELECT to_category, revision
  FROM statement_expense_category_change h
  WHERE h.company_id = e.company_id AND h.transaction_id = e.transaction_id
  ORDER BY h.revision DESC LIMIT 1
) h ON true;
