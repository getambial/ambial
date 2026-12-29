-- Allow immutable reversals of invoice payment matches, director loan advances,
-- and director loan repayments, matching the active/reversal pattern used for
-- statement treatments and Stripe payout matches.

-- 1. Invoice payment matches
ALTER TABLE invoice_payment_match
  ADD COLUMN id text,
  ADD COLUMN active boolean NOT NULL DEFAULT true;

UPDATE invoice_payment_match SET id = transaction_id WHERE id IS NULL;

ALTER TABLE invoice_payment_match
  ALTER COLUMN id SET NOT NULL,
  ALTER COLUMN id SET DEFAULT gen_random_uuid()::text,
  DROP CONSTRAINT invoice_payment_match_pkey,
  DROP CONSTRAINT invoice_payment_match_invoice_id_key,
  ADD PRIMARY KEY (id),
  ADD CONSTRAINT invoice_payment_match_company_id_id_key UNIQUE (company_id, id);

CREATE UNIQUE INDEX invoice_payment_match_active_tx_idx
ON invoice_payment_match(company_id, transaction_id)
WHERE active;

CREATE UNIQUE INDEX invoice_payment_match_active_invoice_idx
ON invoice_payment_match(company_id, invoice_id)
WHERE active;

CREATE VIEW active_invoice_payment_match AS
SELECT id, transaction_id, company_id, invoice_id, evidence_hash, invoice_version, approved_by, approved_at
FROM invoice_payment_match
WHERE active;

CREATE TABLE invoice_payment_match_reversal (
  id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id),
  match_id text NOT NULL,
  invoice_id text NOT NULL,
  transaction_id text NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  reversed_by text NOT NULL REFERENCES "user"(id),
  reversed_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (company_id, match_id) REFERENCES invoice_payment_match(company_id, id),
  FOREIGN KEY (company_id, invoice_id) REFERENCES invoice(company_id, id),
  FOREIGN KEY (company_id, transaction_id) REFERENCES statement_transaction(company_id, id)
);

CREATE INDEX invoice_payment_match_reversal_tx_idx
ON invoice_payment_match_reversal(company_id, transaction_id, reversed_at DESC);

CREATE FUNCTION prevent_invoice_payment_match_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Invoice payment matches are immutable';
  END IF;
  IF OLD.id <> NEW.id
    OR OLD.company_id <> NEW.company_id
    OR OLD.transaction_id <> NEW.transaction_id
    OR OLD.invoice_id <> NEW.invoice_id
    OR OLD.evidence_hash <> NEW.evidence_hash
    OR OLD.invoice_version <> NEW.invoice_version
    OR OLD.approved_by <> NEW.approved_by
    OR OLD.approved_at <> NEW.approved_at
    OR (NOT OLD.active AND NEW.active)
  THEN
    RAISE EXCEPTION 'Invoice payment matches can only be deactivated by reversal';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER invoice_payment_match_immutable
BEFORE UPDATE OR DELETE ON invoice_payment_match
FOR EACH ROW EXECUTE FUNCTION prevent_invoice_payment_match_mutation();

CREATE TRIGGER invoice_payment_match_reversal_immutable
BEFORE UPDATE OR DELETE ON invoice_payment_match_reversal
FOR EACH ROW EXECUTE FUNCTION prevent_reversal_history_mutation();

-- 2. Director loan advances
ALTER TABLE director_loan_advance
  ADD COLUMN id text,
  ADD COLUMN active boolean NOT NULL DEFAULT true;

UPDATE director_loan_advance SET id = transaction_id WHERE id IS NULL;

ALTER TABLE director_loan_advance
  ALTER COLUMN id SET NOT NULL,
  ALTER COLUMN id SET DEFAULT gen_random_uuid()::text,
  DROP CONSTRAINT director_loan_advance_pkey,
  ADD PRIMARY KEY (id),
  ADD CONSTRAINT director_loan_advance_company_id_id_key UNIQUE (company_id, id);

CREATE UNIQUE INDEX director_loan_advance_active_tx_idx
ON director_loan_advance(company_id, transaction_id)
WHERE active;

CREATE VIEW active_director_loan_advance AS
SELECT id, transaction_id, company_id, evidence_hash, currency, minor_units, lender_user_id, approved_by, approved_at
FROM director_loan_advance
WHERE active;

CREATE TABLE director_loan_advance_reversal (
  id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id),
  advance_id text NOT NULL,
  transaction_id text NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  reversed_by text NOT NULL REFERENCES "user"(id),
  reversed_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (company_id, advance_id) REFERENCES director_loan_advance(company_id, id),
  FOREIGN KEY (company_id, transaction_id) REFERENCES statement_transaction(company_id, id)
);

CREATE INDEX director_loan_advance_reversal_tx_idx
ON director_loan_advance_reversal(company_id, transaction_id, reversed_at DESC);

CREATE FUNCTION prevent_director_loan_advance_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Director loan advances are immutable';
  END IF;
  IF OLD.id <> NEW.id
    OR OLD.company_id <> NEW.company_id
    OR OLD.transaction_id <> NEW.transaction_id
    OR OLD.evidence_hash <> NEW.evidence_hash
    OR OLD.currency <> NEW.currency
    OR OLD.minor_units <> NEW.minor_units
    OR OLD.lender_user_id <> NEW.lender_user_id
    OR OLD.approved_by <> NEW.approved_by
    OR OLD.approved_at <> NEW.approved_at
    OR (NOT OLD.active AND NEW.active)
  THEN
    RAISE EXCEPTION 'Director loan advances can only be deactivated by reversal';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER director_loan_advance_immutable
BEFORE UPDATE OR DELETE ON director_loan_advance
FOR EACH ROW EXECUTE FUNCTION prevent_director_loan_advance_mutation();

CREATE TRIGGER director_loan_advance_reversal_immutable
BEFORE UPDATE OR DELETE ON director_loan_advance_reversal
FOR EACH ROW EXECUTE FUNCTION prevent_reversal_history_mutation();

-- 3. Director loan repayments
ALTER TABLE director_loan_repayment
  ADD COLUMN id text,
  ADD COLUMN active boolean NOT NULL DEFAULT true;

UPDATE director_loan_repayment SET id = transaction_id WHERE id IS NULL;

ALTER TABLE director_loan_repayment
  ALTER COLUMN id SET NOT NULL,
  ALTER COLUMN id SET DEFAULT gen_random_uuid()::text,
  DROP CONSTRAINT director_loan_repayment_pkey,
  ADD PRIMARY KEY (id),
  ADD CONSTRAINT director_loan_repayment_company_id_id_key UNIQUE (company_id, id);

CREATE UNIQUE INDEX director_loan_repayment_active_tx_idx
ON director_loan_repayment(company_id, transaction_id)
WHERE active;

CREATE VIEW active_director_loan_repayment AS
SELECT id, transaction_id, company_id, evidence_hash, currency, minor_units, expected_before_minor_units, lender_user_id, approved_by, approved_at
FROM director_loan_repayment
WHERE active;

CREATE TABLE director_loan_repayment_reversal (
  id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id),
  repayment_id text NOT NULL,
  transaction_id text NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  reversed_by text NOT NULL REFERENCES "user"(id),
  reversed_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (company_id, repayment_id) REFERENCES director_loan_repayment(company_id, id),
  FOREIGN KEY (company_id, transaction_id) REFERENCES statement_transaction(company_id, id)
);

CREATE INDEX director_loan_repayment_reversal_tx_idx
ON director_loan_repayment_reversal(company_id, transaction_id, reversed_at DESC);

CREATE FUNCTION prevent_director_loan_repayment_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Director loan repayments are immutable';
  END IF;
  IF OLD.id <> NEW.id
    OR OLD.company_id <> NEW.company_id
    OR OLD.transaction_id <> NEW.transaction_id
    OR OLD.evidence_hash <> NEW.evidence_hash
    OR OLD.currency <> NEW.currency
    OR OLD.minor_units <> NEW.minor_units
    OR OLD.expected_before_minor_units <> NEW.expected_before_minor_units
    OR OLD.lender_user_id <> NEW.lender_user_id
    OR OLD.approved_by <> NEW.approved_by
    OR OLD.approved_at <> NEW.approved_at
    OR (NOT OLD.active AND NEW.active)
  THEN
    RAISE EXCEPTION 'Director loan repayments can only be deactivated by reversal';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER director_loan_repayment_immutable
BEFORE UPDATE OR DELETE ON director_loan_repayment
FOR EACH ROW EXECUTE FUNCTION prevent_director_loan_repayment_mutation();

CREATE TRIGGER director_loan_repayment_reversal_immutable
BEFORE UPDATE OR DELETE ON director_loan_repayment_reversal
FOR EACH ROW EXECUTE FUNCTION prevent_reversal_history_mutation();

-- 4. Voiding unpaid issued invoices (immutable audit record, keeps invoice number reserved)
CREATE TABLE invoice_void (
  invoice_id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  voided_by text NOT NULL REFERENCES "user"(id),
  voided_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (company_id, invoice_id) REFERENCES invoice(company_id, id)
);

CREATE INDEX invoice_void_company_idx ON invoice_void(company_id, voided_at DESC);

CREATE TRIGGER invoice_void_immutable
BEFORE UPDATE OR DELETE ON invoice_void
FOR EACH ROW EXECUTE FUNCTION prevent_reversal_history_mutation();
