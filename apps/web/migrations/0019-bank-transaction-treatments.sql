ALTER TABLE statement_expense
ADD COLUMN active boolean NOT NULL DEFAULT true;

CREATE OR REPLACE VIEW current_statement_expense AS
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
) h ON true
WHERE e.active;

CREATE TABLE statement_expense_reversal (
  id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id),
  transaction_id text NOT NULL,
  previous_category text NOT NULL,
  previous_category_name text NOT NULL,
  previous_description text,
  evidence_hash text NOT NULL,
  currency text NOT NULL CHECK (currency IN ('GBP', 'EUR', 'USD')),
  minor_units text NOT NULL CHECK (minor_units ~ '^[1-9][0-9]*$'),
  expense_date date NOT NULL,
  originally_approved_by text NOT NULL REFERENCES "user"(id),
  originally_approved_at timestamptz NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  reversed_by text NOT NULL REFERENCES "user"(id),
  reversed_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (company_id, transaction_id) REFERENCES statement_transaction(company_id, id)
);

CREATE INDEX statement_expense_reversal_tx_idx
ON statement_expense_reversal(company_id, transaction_id, reversed_at DESC);

CREATE TABLE statement_treatment (
  id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id),
  transaction_id text NOT NULL,
  evidence_hash text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('other-income', 'expense-refund', 'dividend', 'tax-payment')),
  category text,
  currency text NOT NULL CHECK (currency IN ('GBP', 'EUR', 'USD')),
  minor_units text NOT NULL CHECK (minor_units ~ '^[1-9][0-9]*$'),
  treatment_date date NOT NULL,
  description text NOT NULL,
  note text,
  approved_by text NOT NULL REFERENCES "user"(id),
  approved_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  approval_id text NOT NULL CHECK (btrim(approval_id) <> ''),
  active boolean NOT NULL DEFAULT true,
  CHECK ((kind = 'expense-refund' AND category IS NOT NULL) OR (kind <> 'expense-refund' AND category IS NULL)),
  UNIQUE (company_id, approved_by, approval_id),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, transaction_id) REFERENCES statement_transaction(company_id, id),
  FOREIGN KEY (company_id, category) REFERENCES company_expense_category(company_id, id)
);

CREATE UNIQUE INDEX statement_treatment_active_tx_idx
ON statement_treatment(company_id, transaction_id)
WHERE active;

CREATE INDEX statement_treatment_company_date_idx
ON statement_treatment(company_id, treatment_date)
WHERE active;

CREATE VIEW active_statement_treatment AS
SELECT id, company_id, transaction_id, evidence_hash, kind, category, currency,
  minor_units, treatment_date, description, note, approved_by, approved_at, approval_id
FROM statement_treatment
WHERE active;

CREATE TABLE statement_treatment_reversal (
  id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id),
  treatment_id text NOT NULL,
  transaction_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('other-income', 'expense-refund', 'dividend', 'tax-payment')),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  reversed_by text NOT NULL REFERENCES "user"(id),
  reversed_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (company_id, treatment_id) REFERENCES statement_treatment(company_id, id),
  FOREIGN KEY (company_id, transaction_id) REFERENCES statement_transaction(company_id, id)
);

CREATE INDEX statement_treatment_reversal_tx_idx
ON statement_treatment_reversal(company_id, transaction_id, reversed_at DESC);

CREATE FUNCTION prevent_statement_treatment_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Statement treatments are immutable';
  END IF;
  IF OLD.id <> NEW.id
    OR OLD.company_id <> NEW.company_id
    OR OLD.transaction_id <> NEW.transaction_id
    OR OLD.evidence_hash <> NEW.evidence_hash
    OR OLD.kind <> NEW.kind
    OR OLD.category IS DISTINCT FROM NEW.category
    OR OLD.currency <> NEW.currency
    OR OLD.minor_units <> NEW.minor_units
    OR OLD.treatment_date <> NEW.treatment_date
    OR OLD.description <> NEW.description
    OR OLD.note IS DISTINCT FROM NEW.note
    OR OLD.approved_by <> NEW.approved_by
    OR OLD.approved_at <> NEW.approved_at
    OR OLD.approval_id <> NEW.approval_id
    OR (NOT OLD.active AND NEW.active)
  THEN
    RAISE EXCEPTION 'Statement treatments can only be deactivated by reversal';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER statement_treatment_immutable
BEFORE UPDATE OR DELETE ON statement_treatment
FOR EACH ROW EXECUTE FUNCTION prevent_statement_treatment_mutation();

CREATE FUNCTION prevent_reversal_history_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Reversal history is immutable';
END;
$$;

CREATE TRIGGER statement_expense_reversal_immutable
BEFORE UPDATE OR DELETE ON statement_expense_reversal
FOR EACH ROW EXECUTE FUNCTION prevent_reversal_history_mutation();

CREATE TRIGGER statement_treatment_reversal_immutable
BEFORE UPDATE OR DELETE ON statement_treatment_reversal
FOR EACH ROW EXECUTE FUNCTION prevent_reversal_history_mutation();

CREATE OR REPLACE FUNCTION seed_company_categories(target_company text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO company_category_settings(company_id) VALUES (target_company) ON CONFLICT DO NOTHING;
  INSERT INTO company_expense_category(company_id,id,name,description,group_key,position)
  SELECT target_company, seed.id, seed.name, seed.description, seed.id, seed.position FROM (VALUES
    ('materials','Materials & supplies','Materials and supplies used by your business.',0),
    ('office','Office & communications','Office supplies, phone and internet costs.',1),
    ('premises','Premises & utilities','Rent, utilities and other business premises costs.',2),
    ('travel','Travel','Business transport, accommodation and travel costs.',3),
    ('marketing','Marketing & advertising','Advertising and promoting your business.',4),
    ('professional-services','Professional fees','Legal, accounting and other professional services.',5),
    ('insurance','Insurance','Insurance for your business.',6),
    ('bank-fees','Bank & payment fees','Bank charges and payment processing fees.',7),
    ('subscriptions','Subscriptions','Software and other recurring subscriptions.',8),
    ('repairs','Repairs & maintenance','Maintaining and repairing business equipment.',9),
    ('payroll','Director salary & payroll','Director salary, wages and employer payroll costs.',10),
    ('other','Other','Business expenses that need another category.',11)
  ) AS seed(id,name,description,position) ON CONFLICT DO NOTHING;
END;
$$;

INSERT INTO company_expense_category(company_id,id,name,description,group_key,position)
SELECT id, 'payroll', 'Director salary & payroll', 'Director salary, wages and employer payroll costs.', 'payroll', 10
FROM company
ON CONFLICT DO NOTHING;
