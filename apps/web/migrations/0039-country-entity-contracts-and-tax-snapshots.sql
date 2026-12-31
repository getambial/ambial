-- 1. Canonical country-pack entity IDs and country-agnostic business profile format check.
-- Application code validates (country_code, business_type) against countryPackRegistry.
ALTER TABLE company
  DROP CONSTRAINT IF EXISTS company_business_profile_check;

UPDATE company
SET business_type = CASE business_type
  WHEN 'limited-company' THEN 'uk-ltd'
  WHEN 'sole-trader' THEN 'uk-sole-trader'
  ELSE business_type
END
WHERE country_code = 'GB'
  AND business_type IN ('limited-company', 'sole-trader');

ALTER TABLE company
  ADD CONSTRAINT company_business_profile_check CHECK (
    (country_code IS NULL AND business_type IS NULL)
    OR (
      country_code IS NOT NULL
      AND business_type IS NOT NULL
      AND country_code ~ '^[A-Z]{2}$'
      AND business_type ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'
    )
  );

-- 2. Remove the UK-hardcoded PostgreSQL category-seeding trigger; default categories are now
-- seeded from application code using the company's country pack and entity type.
DROP TRIGGER IF EXISTS company_categories_on_create ON company;
DROP FUNCTION IF EXISTS seed_new_company_categories();
DROP FUNCTION IF EXISTS seed_company_categories(text);

-- 3. Snapshot immutable tax semantics on booked expenses and expense reversals so historical
-- tax returns never silently drop entries if active country-pack schedules change later.
ALTER TABLE statement_expense
  ADD COLUMN IF NOT EXISTS vat_rate_code text NULL CHECK (vat_rate_code IS NULL OR btrim(vat_rate_code) <> ''),
  ADD COLUMN IF NOT EXISTS vat_rate_name text NULL CHECK (vat_rate_name IS NULL OR btrim(vat_rate_name) <> ''),
  ADD COLUMN IF NOT EXISTS vat_rate_percentage text NULL
    CHECK (vat_rate_percentage IS NULL OR vat_rate_percentage ~ '^(0|[1-9][0-9]*)(\.[0-9]+)?$'),
  ADD COLUMN IF NOT EXISTS vat_treatment text NULL
    CHECK (vat_treatment IS NULL OR vat_treatment IN ('standard', 'reduced', 'zero', 'exempt', 'reverse-charge', 'outside-scope')),
  ADD COLUMN IF NOT EXISTS vat_recoverable boolean NULL;

UPDATE statement_expense
SET
  vat_rate_code = CASE vat_rate_id
    WHEN 'uk-std-20' THEN 'STD20'
    WHEN 'uk-red-5' THEN 'RED5'
    WHEN 'uk-zero' THEN 'ZERO'
    WHEN 'uk-exempt' THEN 'EXEMPT'
    WHEN 'uk-rc-20' THEN 'RC20'
    WHEN 'uk-rc-5' THEN 'RC5'
    WHEN 'uk-oos' THEN 'OOS'
    ELSE upper(vat_rate_id)
  END,
  vat_rate_name = CASE vat_rate_id
    WHEN 'uk-std-20' THEN 'Standard rate (20%)'
    WHEN 'uk-red-5' THEN 'Reduced rate (5%)'
    WHEN 'uk-zero' THEN 'Zero rated (0%)'
    WHEN 'uk-exempt' THEN 'Exempt'
    WHEN 'uk-rc-20' THEN 'Reverse charge (20%)'
    WHEN 'uk-rc-5' THEN 'Reverse charge (5%)'
    WHEN 'uk-oos' THEN 'Outside the scope of UK VAT'
    ELSE vat_rate_id
  END,
  vat_rate_percentage = CASE vat_rate_id
    WHEN 'uk-std-20' THEN '20'
    WHEN 'uk-red-5' THEN '5'
    WHEN 'uk-zero' THEN '0'
    WHEN 'uk-exempt' THEN '0'
    WHEN 'uk-rc-20' THEN '20'
    WHEN 'uk-rc-5' THEN '5'
    WHEN 'uk-oos' THEN '0'
    ELSE '0'
  END,
  vat_treatment = CASE vat_rate_id
    WHEN 'uk-std-20' THEN 'standard'
    WHEN 'uk-red-5' THEN 'reduced'
    WHEN 'uk-zero' THEN 'zero'
    WHEN 'uk-exempt' THEN 'exempt'
    WHEN 'uk-rc-20' THEN 'reverse-charge'
    WHEN 'uk-rc-5' THEN 'reverse-charge'
    WHEN 'uk-oos' THEN 'outside-scope'
    ELSE 'outside-scope'
  END,
  vat_recoverable = CASE vat_rate_id
    WHEN 'uk-std-20' THEN true
    WHEN 'uk-red-5' THEN true
    WHEN 'uk-zero' THEN true
    WHEN 'uk-exempt' THEN false
    WHEN 'uk-rc-20' THEN true
    WHEN 'uk-rc-5' THEN true
    WHEN 'uk-oos' THEN false
    ELSE false
  END
WHERE vat_rate_id IS NOT NULL
  AND vat_rate_code IS NULL;

ALTER TABLE statement_expense
  DROP CONSTRAINT IF EXISTS statement_expense_vat_fields_all_or_none,
  ADD CONSTRAINT statement_expense_vat_fields_all_or_none CHECK (
    num_nonnulls(
      vat_rate_id,
      net_minor_units,
      vat_minor_units,
      reverse_charge_vat_minor_units,
      vat_rate_code,
      vat_rate_name,
      vat_rate_percentage,
      vat_treatment,
      vat_recoverable
    ) IN (0, 9)
  ),
  ADD CONSTRAINT statement_expense_vat_zero_treatment_percentage CHECK (
    vat_treatment IS NULL
    OR vat_treatment NOT IN ('zero', 'exempt', 'outside-scope')
    OR vat_rate_percentage::numeric = 0
  );

ALTER TABLE personal_expense
  ADD COLUMN IF NOT EXISTS vat_rate_code text NULL CHECK (vat_rate_code IS NULL OR btrim(vat_rate_code) <> ''),
  ADD COLUMN IF NOT EXISTS vat_rate_name text NULL CHECK (vat_rate_name IS NULL OR btrim(vat_rate_name) <> ''),
  ADD COLUMN IF NOT EXISTS vat_rate_percentage text NULL
    CHECK (vat_rate_percentage IS NULL OR vat_rate_percentage ~ '^(0|[1-9][0-9]*)(\.[0-9]+)?$'),
  ADD COLUMN IF NOT EXISTS vat_treatment text NULL
    CHECK (vat_treatment IS NULL OR vat_treatment IN ('standard', 'reduced', 'zero', 'exempt', 'reverse-charge', 'outside-scope')),
  ADD COLUMN IF NOT EXISTS vat_recoverable boolean NULL;

UPDATE personal_expense
SET
  vat_rate_code = CASE vat_rate_id
    WHEN 'uk-std-20' THEN 'STD20'
    WHEN 'uk-red-5' THEN 'RED5'
    WHEN 'uk-zero' THEN 'ZERO'
    WHEN 'uk-exempt' THEN 'EXEMPT'
    WHEN 'uk-rc-20' THEN 'RC20'
    WHEN 'uk-rc-5' THEN 'RC5'
    WHEN 'uk-oos' THEN 'OOS'
    ELSE upper(vat_rate_id)
  END,
  vat_rate_name = CASE vat_rate_id
    WHEN 'uk-std-20' THEN 'Standard rate (20%)'
    WHEN 'uk-red-5' THEN 'Reduced rate (5%)'
    WHEN 'uk-zero' THEN 'Zero rated (0%)'
    WHEN 'uk-exempt' THEN 'Exempt'
    WHEN 'uk-rc-20' THEN 'Reverse charge (20%)'
    WHEN 'uk-rc-5' THEN 'Reverse charge (5%)'
    WHEN 'uk-oos' THEN 'Outside the scope of UK VAT'
    ELSE vat_rate_id
  END,
  vat_rate_percentage = CASE vat_rate_id
    WHEN 'uk-std-20' THEN '20'
    WHEN 'uk-red-5' THEN '5'
    WHEN 'uk-zero' THEN '0'
    WHEN 'uk-exempt' THEN '0'
    WHEN 'uk-rc-20' THEN '20'
    WHEN 'uk-rc-5' THEN '5'
    WHEN 'uk-oos' THEN '0'
    ELSE '0'
  END,
  vat_treatment = CASE vat_rate_id
    WHEN 'uk-std-20' THEN 'standard'
    WHEN 'uk-red-5' THEN 'reduced'
    WHEN 'uk-zero' THEN 'zero'
    WHEN 'uk-exempt' THEN 'exempt'
    WHEN 'uk-rc-20' THEN 'reverse-charge'
    WHEN 'uk-rc-5' THEN 'reverse-charge'
    WHEN 'uk-oos' THEN 'outside-scope'
    ELSE 'outside-scope'
  END,
  vat_recoverable = CASE vat_rate_id
    WHEN 'uk-std-20' THEN true
    WHEN 'uk-red-5' THEN true
    WHEN 'uk-zero' THEN true
    WHEN 'uk-exempt' THEN false
    WHEN 'uk-rc-20' THEN true
    WHEN 'uk-rc-5' THEN true
    WHEN 'uk-oos' THEN false
    ELSE false
  END
WHERE vat_rate_id IS NOT NULL
  AND vat_rate_code IS NULL;

ALTER TABLE personal_expense
  DROP CONSTRAINT IF EXISTS personal_expense_vat_fields_all_or_none,
  ADD CONSTRAINT personal_expense_vat_fields_all_or_none CHECK (
    num_nonnulls(
      vat_rate_id,
      net_minor_units,
      vat_minor_units,
      reverse_charge_vat_minor_units,
      vat_rate_code,
      vat_rate_name,
      vat_rate_percentage,
      vat_treatment,
      vat_recoverable
    ) IN (0, 9)
  ),
  ADD CONSTRAINT personal_expense_vat_zero_treatment_percentage CHECK (
    vat_treatment IS NULL
    OR vat_treatment NOT IN ('zero', 'exempt', 'outside-scope')
    OR vat_rate_percentage::numeric = 0
  );

ALTER TABLE statement_expense_reversal
  ADD COLUMN IF NOT EXISTS vat_rate_code text NULL CHECK (vat_rate_code IS NULL OR btrim(vat_rate_code) <> ''),
  ADD COLUMN IF NOT EXISTS vat_rate_name text NULL CHECK (vat_rate_name IS NULL OR btrim(vat_rate_name) <> ''),
  ADD COLUMN IF NOT EXISTS vat_rate_percentage text NULL
    CHECK (vat_rate_percentage IS NULL OR vat_rate_percentage ~ '^(0|[1-9][0-9]*)(\.[0-9]+)?$'),
  ADD COLUMN IF NOT EXISTS vat_treatment text NULL
    CHECK (vat_treatment IS NULL OR vat_treatment IN ('standard', 'reduced', 'zero', 'exempt', 'reverse-charge', 'outside-scope')),
  ADD COLUMN IF NOT EXISTS vat_recoverable boolean NULL;

ALTER TABLE statement_expense_reversal DISABLE TRIGGER statement_expense_reversal_immutable;

UPDATE statement_expense_reversal
SET
  vat_rate_code = CASE vat_rate_id
    WHEN 'uk-std-20' THEN 'STD20'
    WHEN 'uk-red-5' THEN 'RED5'
    WHEN 'uk-zero' THEN 'ZERO'
    WHEN 'uk-exempt' THEN 'EXEMPT'
    WHEN 'uk-rc-20' THEN 'RC20'
    WHEN 'uk-rc-5' THEN 'RC5'
    WHEN 'uk-oos' THEN 'OOS'
    ELSE upper(vat_rate_id)
  END,
  vat_rate_name = CASE vat_rate_id
    WHEN 'uk-std-20' THEN 'Standard rate (20%)'
    WHEN 'uk-red-5' THEN 'Reduced rate (5%)'
    WHEN 'uk-zero' THEN 'Zero rated (0%)'
    WHEN 'uk-exempt' THEN 'Exempt'
    WHEN 'uk-rc-20' THEN 'Reverse charge (20%)'
    WHEN 'uk-rc-5' THEN 'Reverse charge (5%)'
    WHEN 'uk-oos' THEN 'Outside the scope of UK VAT'
    ELSE vat_rate_id
  END,
  vat_rate_percentage = CASE vat_rate_id
    WHEN 'uk-std-20' THEN '20'
    WHEN 'uk-red-5' THEN '5'
    WHEN 'uk-zero' THEN '0'
    WHEN 'uk-exempt' THEN '0'
    WHEN 'uk-rc-20' THEN '20'
    WHEN 'uk-rc-5' THEN '5'
    WHEN 'uk-oos' THEN '0'
    ELSE '0'
  END,
  vat_treatment = CASE vat_rate_id
    WHEN 'uk-std-20' THEN 'standard'
    WHEN 'uk-red-5' THEN 'reduced'
    WHEN 'uk-zero' THEN 'zero'
    WHEN 'uk-exempt' THEN 'exempt'
    WHEN 'uk-rc-20' THEN 'reverse-charge'
    WHEN 'uk-rc-5' THEN 'reverse-charge'
    WHEN 'uk-oos' THEN 'outside-scope'
    ELSE 'outside-scope'
  END,
  vat_recoverable = CASE vat_rate_id
    WHEN 'uk-std-20' THEN true
    WHEN 'uk-red-5' THEN true
    WHEN 'uk-zero' THEN true
    WHEN 'uk-exempt' THEN false
    WHEN 'uk-rc-20' THEN true
    WHEN 'uk-rc-5' THEN true
    WHEN 'uk-oos' THEN false
    ELSE false
  END
WHERE vat_rate_id IS NOT NULL
  AND vat_rate_code IS NULL;

ALTER TABLE statement_expense_reversal ENABLE TRIGGER statement_expense_reversal_immutable;

ALTER TABLE statement_expense_reversal
  DROP CONSTRAINT IF EXISTS statement_expense_reversal_vat_fields_all_or_none,
  ADD CONSTRAINT statement_expense_reversal_vat_fields_all_or_none CHECK (
    num_nonnulls(
      vat_rate_id,
      net_minor_units,
      vat_minor_units,
      reverse_charge_vat_minor_units,
      vat_rate_code,
      vat_rate_name,
      vat_rate_percentage,
      vat_treatment,
      vat_recoverable
    ) IN (0, 9)
  ),
  ADD CONSTRAINT statement_expense_reversal_vat_zero_treatment_percentage CHECK (
    vat_treatment IS NULL
    OR vat_treatment NOT IN ('zero', 'exempt', 'outside-scope')
    OR vat_rate_percentage::numeric = 0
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
  e.vat_rate_code, e.vat_rate_name, e.vat_rate_percentage, e.vat_treatment, e.vat_recoverable
FROM statement_expense e
LEFT JOIN LATERAL (
  SELECT to_category, revision
  FROM statement_expense_category_change h
  WHERE h.company_id = e.company_id AND h.transaction_id = e.transaction_id
  ORDER BY h.revision DESC LIMIT 1
) h ON true
WHERE e.active;
