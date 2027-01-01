-- 1. First-class financial counterparties (directors, owners, shareholders, employees)
-- separated from authenticated actors (approved_by, recorded_by, reversed_by).
CREATE TABLE company_party (
  id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('director', 'shareholder', 'owner', 'employee', 'other')),
  display_name text NOT NULL CHECK (length(btrim(display_name)) BETWEEN 1 AND 120),
  linked_user_id text NULL REFERENCES "user"(id) ON DELETE SET NULL,
  archived boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (company_id, id)
);

CREATE UNIQUE INDEX company_party_company_linked_user_idx
  ON company_party(company_id, linked_user_id)
  WHERE linked_user_id IS NOT NULL;

CREATE INDEX company_party_company_idx
  ON company_party(company_id, archived, display_name);

-- Seed a counterparty record for every existing company owner and any user referenced by
-- existing director-loan advances, repayments, personal expenses, or opening balances.
INSERT INTO company_party (id, company_id, kind, display_name, linked_user_id)
SELECT
  gen_random_uuid()::text,
  src.company_id,
  CASE WHEN c.business_type = 'uk-sole-trader' THEN 'owner' ELSE 'director' END,
  left(COALESCE(NULLIF(btrim(u.name), ''), NULLIF(btrim(u.email), ''), 'Director'), 120),
  src.user_id
FROM (
  SELECT company_id, user_id FROM company_member WHERE role = 'owner'
  UNION
  SELECT company_id, lender_user_id AS user_id FROM director_loan_advance
  UNION
  SELECT company_id, lender_user_id AS user_id FROM director_loan_repayment
  UNION
  SELECT company_id, paid_by AS user_id FROM personal_expense
  UNION
  SELECT company_id, payer_user_id AS user_id FROM company_opening_balance WHERE payer_user_id IS NOT NULL
) src
JOIN company c ON c.id = src.company_id
JOIN "user" u ON u.id = src.user_id
ON CONFLICT (company_id, linked_user_id) WHERE linked_user_id IS NOT NULL DO NOTHING;

-- 2. Director loan advances: link every advance to a company_party while keeping lender_user_id nullable
-- for non-user counterparties, and store durable approval identity to prevent replay after reversal.
ALTER TABLE director_loan_advance
  ADD COLUMN IF NOT EXISTS party_id text NULL,
  ADD COLUMN IF NOT EXISTS approval_id text NULL,
  ALTER COLUMN lender_user_id DROP NOT NULL;

ALTER TABLE director_loan_advance DISABLE TRIGGER director_loan_advance_immutable;

UPDATE director_loan_advance a
SET party_id = p.id
FROM company_party p
WHERE p.company_id = a.company_id
  AND p.linked_user_id = a.lender_user_id
  AND a.party_id IS NULL;

ALTER TABLE director_loan_advance ENABLE TRIGGER director_loan_advance_immutable;

ALTER TABLE director_loan_advance
  ALTER COLUMN party_id SET NOT NULL,
  ADD CONSTRAINT director_loan_advance_party_fk
    FOREIGN KEY (company_id, party_id) REFERENCES company_party(company_id, id);

CREATE INDEX director_loan_advance_party_idx
  ON director_loan_advance(company_id, party_id, currency);

CREATE UNIQUE INDEX director_loan_advance_approval_idx
  ON director_loan_advance(company_id, approved_by, approval_id, transaction_id)
  WHERE approval_id IS NOT NULL;

CREATE TABLE director_loan_advance_approval (
  company_id text NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  approved_by text NOT NULL REFERENCES "user"(id),
  approval_id text NOT NULL CHECK (
    approval_id = btrim(approval_id, E' \t\n\r\u000B\f\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF')
    AND length(approval_id) BETWEEN 1 AND 120
  ),
  confirmation jsonb NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (company_id, approved_by, approval_id)
);

CREATE OR REPLACE FUNCTION prevent_director_loan_advance_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Director loan advances are immutable';
  END IF;
  IF OLD.id IS DISTINCT FROM NEW.id
    OR OLD.company_id IS DISTINCT FROM NEW.company_id
    OR OLD.transaction_id IS DISTINCT FROM NEW.transaction_id
    OR OLD.evidence_hash IS DISTINCT FROM NEW.evidence_hash
    OR OLD.currency IS DISTINCT FROM NEW.currency
    OR OLD.minor_units IS DISTINCT FROM NEW.minor_units
    OR OLD.lender_user_id IS DISTINCT FROM NEW.lender_user_id
    OR OLD.party_id IS DISTINCT FROM NEW.party_id
    OR OLD.approval_id IS DISTINCT FROM NEW.approval_id
    OR OLD.approved_by IS DISTINCT FROM NEW.approved_by
    OR OLD.approved_at IS DISTINCT FROM NEW.approved_at
    OR (NOT OLD.active AND NEW.active)
  THEN
    RAISE EXCEPTION 'Director loan advances can only be deactivated by reversal';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE VIEW active_director_loan_advance AS
SELECT id, transaction_id, company_id, evidence_hash, currency, minor_units,
       lender_user_id, approved_by, approved_at, party_id
FROM director_loan_advance
WHERE active;

-- 3. Director loan repayments: link every repayment to a company_party.
ALTER TABLE director_loan_repayment
  ADD COLUMN IF NOT EXISTS party_id text NULL,
  ALTER COLUMN lender_user_id DROP NOT NULL;

ALTER TABLE director_loan_repayment DISABLE TRIGGER director_loan_repayment_immutable;

UPDATE director_loan_repayment r
SET party_id = p.id
FROM company_party p
WHERE p.company_id = r.company_id
  AND p.linked_user_id = r.lender_user_id
  AND r.party_id IS NULL;

ALTER TABLE director_loan_repayment ENABLE TRIGGER director_loan_repayment_immutable;

ALTER TABLE director_loan_repayment
  ALTER COLUMN party_id SET NOT NULL,
  ADD CONSTRAINT director_loan_repayment_party_fk
    FOREIGN KEY (company_id, party_id) REFERENCES company_party(company_id, id);

CREATE INDEX director_loan_repayment_party_idx
  ON director_loan_repayment(company_id, party_id, currency);

CREATE OR REPLACE FUNCTION prevent_director_loan_repayment_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Director loan repayments are immutable';
  END IF;
  IF OLD.id IS DISTINCT FROM NEW.id
    OR OLD.company_id IS DISTINCT FROM NEW.company_id
    OR OLD.transaction_id IS DISTINCT FROM NEW.transaction_id
    OR OLD.evidence_hash IS DISTINCT FROM NEW.evidence_hash
    OR OLD.currency IS DISTINCT FROM NEW.currency
    OR OLD.minor_units IS DISTINCT FROM NEW.minor_units
    OR OLD.expected_before_minor_units IS DISTINCT FROM NEW.expected_before_minor_units
    OR OLD.lender_user_id IS DISTINCT FROM NEW.lender_user_id
    OR OLD.party_id IS DISTINCT FROM NEW.party_id
    OR OLD.approved_by IS DISTINCT FROM NEW.approved_by
    OR OLD.approved_at IS DISTINCT FROM NEW.approved_at
    OR (NOT OLD.active AND NEW.active)
  THEN
    RAISE EXCEPTION 'Director loan repayments can only be deactivated by reversal';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE VIEW active_director_loan_repayment AS
SELECT id, transaction_id, company_id, evidence_hash, currency, minor_units,
       expected_before_minor_units, lender_user_id, approved_by, approved_at, party_id
FROM director_loan_repayment
WHERE active;

-- 4. Personal expenses: separate the authenticated actor (`recorded_by`, used for idempotency)
-- from the accounting counterparty (`party_id`, credited on the director's loan account).
ALTER TABLE personal_expense
  ADD COLUMN IF NOT EXISTS party_id text NULL,
  ADD COLUMN IF NOT EXISTS recorded_by text NULL REFERENCES "user"(id),
  ALTER COLUMN paid_by DROP NOT NULL;

UPDATE personal_expense pe
SET
  party_id = p.id,
  recorded_by = COALESCE(pe.recorded_by, pe.paid_by)
FROM company_party p
WHERE p.company_id = pe.company_id
  AND p.linked_user_id = pe.paid_by
  AND (pe.party_id IS NULL OR pe.recorded_by IS NULL);

ALTER TABLE personal_expense
  ALTER COLUMN party_id SET NOT NULL,
  ALTER COLUMN recorded_by SET NOT NULL,
  DROP CONSTRAINT IF EXISTS personal_expense_company_id_paid_by_approval_id_key,
  ADD CONSTRAINT personal_expense_company_recorded_approval_key
    UNIQUE (company_id, recorded_by, approval_id),
  ADD CONSTRAINT personal_expense_party_fk
    FOREIGN KEY (company_id, party_id) REFERENCES company_party(company_id, id);

CREATE INDEX personal_expense_party_idx
  ON personal_expense(company_id, party_id, currency, expense_date);

-- Extend personal_expense immutability trigger so counterparty and actor identity are also immutable.
CREATE OR REPLACE FUNCTION prevent_personal_expense_vat_snapshot_mutation()
RETURNS trigger AS $$
BEGIN
  IF NEW.party_id IS DISTINCT FROM OLD.party_id
    OR NEW.recorded_by IS DISTINCT FROM OLD.recorded_by
    OR NEW.paid_by IS DISTINCT FROM OLD.paid_by
    OR NEW.vat_rate_id IS DISTINCT FROM OLD.vat_rate_id
    OR NEW.net_minor_units IS DISTINCT FROM OLD.net_minor_units
    OR NEW.vat_minor_units IS DISTINCT FROM OLD.vat_minor_units
    OR NEW.reverse_charge_vat_minor_units IS DISTINCT FROM OLD.reverse_charge_vat_minor_units
    OR NEW.vat_rate_code IS DISTINCT FROM OLD.vat_rate_code
    OR NEW.vat_rate_name IS DISTINCT FROM OLD.vat_rate_name
    OR NEW.vat_rate_percentage IS DISTINCT FROM OLD.vat_rate_percentage
    OR NEW.vat_treatment IS DISTINCT FROM OLD.vat_treatment
    OR NEW.vat_recoverable IS DISTINCT FROM OLD.vat_recoverable
  THEN
    RAISE EXCEPTION 'Counterparty, actor, and VAT snapshot columns on personal_expense are immutable; reverse the expense instead';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 5. Company opening balances: link director-loan opening balances to company_party, add revision
-- tracking, and persist durable operation receipts that survive subsequent updates or deletions.
ALTER TABLE company
  ADD COLUMN IF NOT EXISTS opening_balance_version integer NOT NULL DEFAULT 0 CHECK (
    opening_balance_version >= 0
  );

ALTER TABLE company_opening_balance
  ADD COLUMN IF NOT EXISTS party_id text NULL,
  ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1);

CREATE TABLE company_opening_balance_operation (
  company_id text NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  recorded_by text NOT NULL REFERENCES "user"(id),
  operation_id text NOT NULL CHECK (
    operation_id = btrim(operation_id, E' \t\n\r\u000B\f\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF')
    AND length(operation_id) BETWEEN 1 AND 120
  ),
  request_fingerprint jsonb NOT NULL,
  balance_id text NOT NULL,
  resulting_revision integer NOT NULL CHECK (resulting_revision >= 1),
  snapshot_version integer NOT NULL DEFAULT 0 CHECK (snapshot_version >= 0),
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (company_id, recorded_by, operation_id)
);

UPDATE company_opening_balance o
SET party_id = p.id
FROM company_party p
WHERE o.account_kind = 'director-loan'
  AND p.company_id = o.company_id
  AND p.linked_user_id = o.payer_user_id
  AND o.party_id IS NULL;

DO $$
DECLARE
  c_name text;
BEGIN
  FOR c_name IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'company_opening_balance'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%payer_user_id%'
  LOOP
    EXECUTE format('ALTER TABLE company_opening_balance DROP CONSTRAINT %I', c_name);
  END LOOP;
END
$$;

DROP INDEX IF EXISTS company_opening_director_idx;

ALTER TABLE company_opening_balance
  ADD CONSTRAINT company_opening_balance_party_fk
    FOREIGN KEY (company_id, party_id) REFERENCES company_party(company_id, id),
  ADD CONSTRAINT company_opening_balance_account_fields_check CHECK (
    (
      account_kind = 'wallet'
      AND provider IS NOT NULL
      AND btrim(provider) <> ''
      AND account IS NOT NULL
      AND btrim(account) <> ''
      AND payer_user_id IS NULL
      AND party_id IS NULL
    )
    OR (
      account_kind = 'director-loan'
      AND provider IS NULL
      AND account IS NULL
      AND party_id IS NOT NULL
    )
  );

CREATE UNIQUE INDEX company_opening_director_party_idx
  ON company_opening_balance(company_id, party_id, currency)
  WHERE account_kind = 'director-loan';

-- 6. Expense approval generation and durable approval receipts for individual expense approvals
-- and invoice payment matches so replaying an already-reversed approval never recreates it and
-- stale reversals or category changes cannot affect replacement classifications.
ALTER TABLE statement_expense
  ADD COLUMN IF NOT EXISTS approval_generation integer NOT NULL DEFAULT 1 CHECK (approval_generation >= 1);

ALTER TABLE statement_expense_reversal
  ADD COLUMN IF NOT EXISTS approval_generation integer NULL CHECK (
    approval_generation IS NULL OR approval_generation >= 1
  );

CREATE TABLE statement_expense_approval (
  company_id text NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  approved_by text NOT NULL REFERENCES "user"(id),
  approval_id text NOT NULL CHECK (
    approval_id = btrim(approval_id, E' \t\n\r\u000B\f\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF')
    AND length(approval_id) BETWEEN 1 AND 120
  ),
  confirmation jsonb NOT NULL,
  approval_generation integer NULL CHECK (
    approval_generation IS NULL OR approval_generation >= 1
  ),
  approved_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (company_id, approved_by, approval_id)
);

CREATE TABLE invoice_payment_match_approval (
  company_id text NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  approved_by text NOT NULL REFERENCES "user"(id),
  approval_id text NOT NULL CHECK (
    approval_id = btrim(approval_id, E' \t\n\r\u000B\f\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF')
    AND length(approval_id) BETWEEN 1 AND 120
  ),
  confirmation jsonb NOT NULL,
  match_id text NULL,
  approved_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (company_id, approved_by, approval_id)
);

CREATE OR REPLACE VIEW current_statement_expense AS
SELECT e.transaction_id, e.company_id, e.evidence_hash,
  COALESCE(h.to_category, e.category) AS category,
  e.currency, e.minor_units, e.expense_date, e.description,
  e.approved_by, e.approved_at, e.expense_description,
  e.category AS original_category,
  COALESCE(h.revision, 0) AS category_revision,
  e.vat_rate_id, e.net_minor_units, e.vat_minor_units, e.reverse_charge_vat_minor_units,
  e.bank_rule_id, e.bank_rule_name, e.auto_approved,
  e.vat_rate_code, e.vat_rate_name, e.vat_rate_percentage, e.vat_treatment, e.vat_recoverable,
  e.approval_generation
FROM statement_expense e
LEFT JOIN LATERAL (
  SELECT to_category, revision
  FROM statement_expense_category_change h
  WHERE h.company_id = e.company_id AND h.transaction_id = e.transaction_id
  ORDER BY h.revision DESC LIMIT 1
) h ON true
WHERE e.active;

-- 7. Widen company_member.role now that counterparty separation and mandatory write permissions are in place.
ALTER TABLE company_member
  DROP CONSTRAINT IF EXISTS company_member_role_check,
  ADD CONSTRAINT company_member_role_check
    CHECK (role IN ('owner', 'accountant', 'bookkeeper', 'viewer'));
