-- Company-scoped deterministic bank rules for expense categorisation and opt-in auto-approval.

CREATE TABLE bank_rule (
  id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  name text NOT NULL,
  position integer NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  auto_approve boolean NOT NULL DEFAULT false,
  action_type text NOT NULL DEFAULT 'expense' CHECK (action_type IN ('expense')),
  match_field text NOT NULL DEFAULT 'description_or_reference'
    CHECK (match_field IN ('description', 'reference', 'description_or_reference')),
  match_operator text NOT NULL DEFAULT 'contains'
    CHECK (match_operator IN ('contains', 'starts_with', 'exact')),
  match_value text NOT NULL,
  account_filter text,
  currency_filter text,
  min_amount_minor text CHECK (min_amount_minor IS NULL OR min_amount_minor ~ '^[0-9]+$'),
  max_amount_minor text CHECK (max_amount_minor IS NULL OR max_amount_minor ~ '^[0-9]+$'),
  category_id text NOT NULL,
  vat_rate_id text,
  expense_description text,
  created_by text NOT NULL REFERENCES "user"(id),
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (company_id, category_id)
    REFERENCES company_expense_category(company_id, id) ON DELETE RESTRICT,
  CHECK (char_length(trim(name)) > 0 AND char_length(name) <= 120),
  CHECK (char_length(trim(match_value)) > 0 AND char_length(match_value) <= 120),
  CHECK (account_filter IS NULL OR (char_length(trim(account_filter)) > 0 AND char_length(account_filter) <= 120)),
  CHECK (expense_description IS NULL OR char_length(expense_description) <= 200),
  CHECK ((min_amount_minor IS NULL AND max_amount_minor IS NULL) OR currency_filter IS NOT NULL),
  CHECK (
    min_amount_minor IS NULL
    OR max_amount_minor IS NULL
    OR min_amount_minor::numeric <= max_amount_minor::numeric
  )
);

CREATE INDEX bank_rule_company_order_idx
  ON bank_rule (company_id, position, created_at, id);

ALTER TABLE statement_expense
  ADD COLUMN bank_rule_id text REFERENCES bank_rule(id) ON DELETE SET NULL,
  ADD COLUMN bank_rule_name text,
  ADD COLUMN auto_approved boolean NOT NULL DEFAULT false;

CREATE OR REPLACE VIEW current_statement_expense AS
SELECT e.transaction_id, e.company_id, e.evidence_hash,
  COALESCE(h.to_category, e.category) AS category,
  e.currency, e.minor_units, e.expense_date, e.description,
  e.approved_by, e.approved_at, e.expense_description,
  e.category AS original_category,
  COALESCE(h.revision, 0) AS category_revision,
  e.vat_rate_id, e.net_minor_units, e.vat_minor_units, e.reverse_charge_vat_minor_units,
  e.bank_rule_id, e.bank_rule_name, e.auto_approved
FROM statement_expense e
LEFT JOIN LATERAL (
  SELECT to_category, revision
  FROM statement_expense_category_change h
  WHERE h.company_id = e.company_id AND h.transaction_id = e.transaction_id
  ORDER BY h.revision DESC LIMIT 1
) h ON true
WHERE e.active;
