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

ALTER TABLE personal_expense
  ADD COLUMN IF NOT EXISTS vat_rate_code text NULL CHECK (vat_rate_code IS NULL OR btrim(vat_rate_code) <> ''),
  ADD COLUMN IF NOT EXISTS vat_rate_name text NULL CHECK (vat_rate_name IS NULL OR btrim(vat_rate_name) <> ''),
  ADD COLUMN IF NOT EXISTS vat_rate_percentage text NULL
    CHECK (vat_rate_percentage IS NULL OR vat_rate_percentage ~ '^(0|[1-9][0-9]*)(\.[0-9]+)?$'),
  ADD COLUMN IF NOT EXISTS vat_treatment text NULL
    CHECK (vat_treatment IS NULL OR vat_treatment IN ('standard', 'reduced', 'zero', 'exempt', 'reverse-charge', 'outside-scope')),
  ADD COLUMN IF NOT EXISTS vat_recoverable boolean NULL;

ALTER TABLE statement_expense_reversal
  ADD COLUMN IF NOT EXISTS vat_rate_code text NULL CHECK (vat_rate_code IS NULL OR btrim(vat_rate_code) <> ''),
  ADD COLUMN IF NOT EXISTS vat_rate_name text NULL CHECK (vat_rate_name IS NULL OR btrim(vat_rate_name) <> ''),
  ADD COLUMN IF NOT EXISTS vat_rate_percentage text NULL
    CHECK (vat_rate_percentage IS NULL OR vat_rate_percentage ~ '^(0|[1-9][0-9]*)(\.[0-9]+)?$'),
  ADD COLUMN IF NOT EXISTS vat_treatment text NULL
    CHECK (vat_treatment IS NULL OR vat_treatment IN ('standard', 'reduced', 'zero', 'exempt', 'reverse-charge', 'outside-scope')),
  ADD COLUMN IF NOT EXISTS vat_recoverable boolean NULL;

-- Single authoritative mapping for known historical UK VAT rates. Any unmapped rate ID
-- aborts migration rather than manufacturing accounting semantics.
CREATE TEMP TABLE _ambial_0039_known_vat_rates (
  vat_rate_id text PRIMARY KEY,
  vat_rate_code text NOT NULL,
  vat_rate_name text NOT NULL,
  vat_rate_percentage text NOT NULL,
  vat_treatment text NOT NULL,
  vat_recoverable boolean NOT NULL
);

INSERT INTO _ambial_0039_known_vat_rates (
  vat_rate_id, vat_rate_code, vat_rate_name, vat_rate_percentage, vat_treatment, vat_recoverable
) VALUES
  ('uk-std-20', 'STD20', 'Standard rate (20%)', '20', 'standard', true),
  ('uk-red-5', 'RED5', 'Reduced rate (5%)', '5', 'reduced', true),
  ('uk-zero', 'ZERO', 'Zero rated (0%)', '0', 'zero', true),
  ('uk-exempt', 'EXEMPT', 'Exempt', '0', 'exempt', false),
  ('uk-rc-20', 'RC20', 'Reverse charge (20%)', '20', 'reverse-charge', true),
  ('uk-rc-5', 'RC5', 'Reverse charge (5%)', '5', 'reverse-charge', true),
  ('uk-oos', 'OOS', 'Outside the scope of UK VAT', '0', 'outside-scope', false);

DO $$
DECLARE
  unknown_rates text;
BEGIN
  SELECT string_agg(DISTINCT format('%s (%s)', tbl, rate_id), ', ' ORDER BY format('%s (%s)', tbl, rate_id))
  INTO unknown_rates
  FROM (
    SELECT 'statement_expense' AS tbl, vat_rate_id AS rate_id
    FROM statement_expense
    WHERE vat_rate_id IS NOT NULL AND vat_rate_code IS NULL
    UNION ALL
    SELECT 'personal_expense' AS tbl, vat_rate_id AS rate_id
    FROM personal_expense
    WHERE vat_rate_id IS NOT NULL AND vat_rate_code IS NULL
    UNION ALL
    SELECT 'statement_expense_reversal' AS tbl, vat_rate_id AS rate_id
    FROM statement_expense_reversal
    WHERE vat_rate_id IS NOT NULL AND vat_rate_code IS NULL
  ) pending
  WHERE NOT EXISTS (
    SELECT 1 FROM _ambial_0039_known_vat_rates k WHERE k.vat_rate_id = pending.rate_id
  );

  IF unknown_rates IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 0039 aborted: unmapped historical vat_rate_id values found (%). Backfill explicit tax snapshot metadata before applying this migration.', unknown_rates;
  END IF;
END
$$;

UPDATE statement_expense e
SET
  vat_rate_code = k.vat_rate_code,
  vat_rate_name = k.vat_rate_name,
  vat_rate_percentage = k.vat_rate_percentage,
  vat_treatment = k.vat_treatment,
  vat_recoverable = k.vat_recoverable
FROM _ambial_0039_known_vat_rates k
WHERE e.vat_rate_id = k.vat_rate_id
  AND e.vat_rate_code IS NULL;

UPDATE personal_expense p
SET
  vat_rate_code = k.vat_rate_code,
  vat_rate_name = k.vat_rate_name,
  vat_rate_percentage = k.vat_rate_percentage,
  vat_treatment = k.vat_treatment,
  vat_recoverable = k.vat_recoverable
FROM _ambial_0039_known_vat_rates k
WHERE p.vat_rate_id = k.vat_rate_id
  AND p.vat_rate_code IS NULL;

ALTER TABLE statement_expense_reversal DISABLE TRIGGER statement_expense_reversal_immutable;

UPDATE statement_expense_reversal r
SET
  vat_rate_code = k.vat_rate_code,
  vat_rate_name = k.vat_rate_name,
  vat_rate_percentage = k.vat_rate_percentage,
  vat_treatment = k.vat_treatment,
  vat_recoverable = k.vat_recoverable
FROM _ambial_0039_known_vat_rates k
WHERE r.vat_rate_id = k.vat_rate_id
  AND r.vat_rate_code IS NULL;

-- Align legacy reversal timestamps that lost sub-millisecond precision when copied through JS Date
-- before migration 0039, so existing reversed expenses remain cleanly reapprovable.
UPDATE statement_expense_reversal r
SET originally_approved_at = e.approved_at
FROM statement_expense e
WHERE NOT e.active
  AND r.company_id = e.company_id
  AND r.transaction_id = e.transaction_id
  AND r.originally_approved_by = e.approved_by
  AND r.originally_approved_at <> e.approved_at
  AND date_trunc('milliseconds', e.approved_at) = r.originally_approved_at;

ALTER TABLE statement_expense_reversal ENABLE TRIGGER statement_expense_reversal_immutable;

DROP TABLE _ambial_0039_known_vat_rates;

ALTER TABLE statement_expense
  DROP CONSTRAINT IF EXISTS statement_expense_vat_fields_all_or_none,
  DROP CONSTRAINT IF EXISTS statement_expense_vat_zero_treatment_percentage,
  DROP CONSTRAINT IF EXISTS statement_expense_vat_treatment_amounts_check,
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
  ),
  ADD CONSTRAINT statement_expense_vat_treatment_amounts_check CHECK (
    vat_treatment IS NULL
    OR (
      CASE vat_treatment
        WHEN 'reverse-charge' THEN
          vat_minor_units::numeric = 0
          AND net_minor_units::numeric = minor_units::numeric
        WHEN 'zero' THEN
          vat_minor_units::numeric = 0
          AND reverse_charge_vat_minor_units::numeric = 0
          AND net_minor_units::numeric = minor_units::numeric
        WHEN 'exempt' THEN
          vat_minor_units::numeric = 0
          AND reverse_charge_vat_minor_units::numeric = 0
          AND net_minor_units::numeric = minor_units::numeric
        WHEN 'outside-scope' THEN
          vat_minor_units::numeric = 0
          AND reverse_charge_vat_minor_units::numeric = 0
          AND net_minor_units::numeric = minor_units::numeric
        WHEN 'standard' THEN
          reverse_charge_vat_minor_units::numeric = 0
          AND net_minor_units::numeric + vat_minor_units::numeric = minor_units::numeric
        WHEN 'reduced' THEN
          reverse_charge_vat_minor_units::numeric = 0
          AND net_minor_units::numeric + vat_minor_units::numeric = minor_units::numeric
        ELSE false
      END
    )
  );

ALTER TABLE personal_expense
  DROP CONSTRAINT IF EXISTS personal_expense_vat_fields_all_or_none,
  DROP CONSTRAINT IF EXISTS personal_expense_vat_zero_treatment_percentage,
  DROP CONSTRAINT IF EXISTS personal_expense_vat_treatment_amounts_check,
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
  ),
  ADD CONSTRAINT personal_expense_vat_treatment_amounts_check CHECK (
    vat_treatment IS NULL
    OR (
      CASE vat_treatment
        WHEN 'reverse-charge' THEN
          vat_minor_units = 0
          AND net_minor_units = minor_units
        WHEN 'zero' THEN
          vat_minor_units = 0
          AND reverse_charge_vat_minor_units = 0
          AND net_minor_units = minor_units
        WHEN 'exempt' THEN
          vat_minor_units = 0
          AND reverse_charge_vat_minor_units = 0
          AND net_minor_units = minor_units
        WHEN 'outside-scope' THEN
          vat_minor_units = 0
          AND reverse_charge_vat_minor_units = 0
          AND net_minor_units = minor_units
        WHEN 'standard' THEN
          reverse_charge_vat_minor_units = 0
          AND net_minor_units + vat_minor_units = minor_units
        WHEN 'reduced' THEN
          reverse_charge_vat_minor_units = 0
          AND net_minor_units + vat_minor_units = minor_units
        ELSE false
      END
    )
  );

ALTER TABLE statement_expense_reversal
  DROP CONSTRAINT IF EXISTS statement_expense_reversal_vat_fields_all_or_none,
  DROP CONSTRAINT IF EXISTS statement_expense_reversal_vat_zero_treatment_percentage,
  DROP CONSTRAINT IF EXISTS statement_expense_reversal_vat_treatment_amounts_check,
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
  ),
  ADD CONSTRAINT statement_expense_reversal_vat_treatment_amounts_check CHECK (
    vat_treatment IS NULL
    OR (
      CASE vat_treatment
        WHEN 'reverse-charge' THEN
          vat_minor_units::numeric = 0
          AND net_minor_units::numeric = minor_units::numeric
        WHEN 'zero' THEN
          vat_minor_units::numeric = 0
          AND reverse_charge_vat_minor_units::numeric = 0
          AND net_minor_units::numeric = minor_units::numeric
        WHEN 'exempt' THEN
          vat_minor_units::numeric = 0
          AND reverse_charge_vat_minor_units::numeric = 0
          AND net_minor_units::numeric = minor_units::numeric
        WHEN 'outside-scope' THEN
          vat_minor_units::numeric = 0
          AND reverse_charge_vat_minor_units::numeric = 0
          AND net_minor_units::numeric = minor_units::numeric
        WHEN 'standard' THEN
          reverse_charge_vat_minor_units::numeric = 0
          AND net_minor_units::numeric + vat_minor_units::numeric = minor_units::numeric
        WHEN 'reduced' THEN
          reverse_charge_vat_minor_units::numeric = 0
          AND net_minor_units::numeric + vat_minor_units::numeric = minor_units::numeric
        ELSE false
      END
    )
  );

-- Protect persisted tax snapshot columns, approval identity, and active transitions against
-- silent in-place mutation. Both deactivation (OLD.active = true -> NEW.active = false) and
-- reactivation (OLD.active = false -> NEW.active = true) require an immutable reversal matching
-- the previous approval; reactivation also requires a strictly newer approved_at timestamp.
CREATE OR REPLACE FUNCTION prevent_booked_expense_vat_snapshot_mutation()
RETURNS trigger AS $$
DECLARE
  vat_changed boolean := (
    NEW.vat_rate_id IS DISTINCT FROM OLD.vat_rate_id
    OR NEW.net_minor_units IS DISTINCT FROM OLD.net_minor_units
    OR NEW.vat_minor_units IS DISTINCT FROM OLD.vat_minor_units
    OR NEW.reverse_charge_vat_minor_units IS DISTINCT FROM OLD.reverse_charge_vat_minor_units
    OR NEW.vat_rate_code IS DISTINCT FROM OLD.vat_rate_code
    OR NEW.vat_rate_name IS DISTINCT FROM OLD.vat_rate_name
    OR NEW.vat_rate_percentage IS DISTINCT FROM OLD.vat_rate_percentage
    OR NEW.vat_treatment IS DISTINCT FROM OLD.vat_treatment
    OR NEW.vat_recoverable IS DISTINCT FROM OLD.vat_recoverable
  );
  has_matching_reversal boolean;
BEGIN
  IF NOT (NOT OLD.active AND NEW.active) THEN
    IF NEW.approved_at IS DISTINCT FROM OLD.approved_at
      OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
    THEN
      RAISE EXCEPTION 'Approval metadata on statement_expense is immutable; reverse and reapprove instead';
    END IF;
    IF vat_changed THEN
      RAISE EXCEPTION 'VAT snapshot columns on statement_expense are immutable; reverse and reapprove instead';
    END IF;
    IF OLD.active AND NOT NEW.active THEN
      SELECT EXISTS (
        SELECT 1
        FROM statement_expense_reversal r
        WHERE r.company_id = OLD.company_id
          AND r.transaction_id = OLD.transaction_id
          AND r.originally_approved_by = OLD.approved_by
          AND r.originally_approved_at = OLD.approved_at
      ) INTO has_matching_reversal;
      IF NOT has_matching_reversal THEN
        RAISE EXCEPTION 'Deactivating statement_expense requires an immutable reversal for the current approval';
      END IF;
    END IF;
  ELSE
    IF NEW.approved_at <= OLD.approved_at THEN
      RAISE EXCEPTION 'Reactivating statement_expense requires a newer approved_at timestamp';
    END IF;
    SELECT EXISTS (
      SELECT 1
      FROM statement_expense_reversal r
      WHERE r.company_id = OLD.company_id
        AND r.transaction_id = OLD.transaction_id
        AND r.originally_approved_by = OLD.approved_by
        AND r.originally_approved_at = OLD.approved_at
    ) INTO has_matching_reversal;
    IF NOT has_matching_reversal THEN
      RAISE EXCEPTION 'Reactivating statement_expense requires an immutable reversal for the previous approval';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS statement_expense_vat_snapshot_immutable ON statement_expense;
CREATE TRIGGER statement_expense_vat_snapshot_immutable
  BEFORE UPDATE ON statement_expense
  FOR EACH ROW
  EXECUTE FUNCTION prevent_booked_expense_vat_snapshot_mutation();

CREATE OR REPLACE FUNCTION prevent_personal_expense_vat_snapshot_mutation()
RETURNS trigger AS $$
BEGIN
  IF NEW.vat_rate_id IS DISTINCT FROM OLD.vat_rate_id
    OR NEW.net_minor_units IS DISTINCT FROM OLD.net_minor_units
    OR NEW.vat_minor_units IS DISTINCT FROM OLD.vat_minor_units
    OR NEW.reverse_charge_vat_minor_units IS DISTINCT FROM OLD.reverse_charge_vat_minor_units
    OR NEW.vat_rate_code IS DISTINCT FROM OLD.vat_rate_code
    OR NEW.vat_rate_name IS DISTINCT FROM OLD.vat_rate_name
    OR NEW.vat_rate_percentage IS DISTINCT FROM OLD.vat_rate_percentage
    OR NEW.vat_treatment IS DISTINCT FROM OLD.vat_treatment
    OR NEW.vat_recoverable IS DISTINCT FROM OLD.vat_recoverable
  THEN
    RAISE EXCEPTION 'VAT snapshot columns on personal_expense are immutable; reverse the expense instead';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS personal_expense_vat_snapshot_immutable ON personal_expense;
CREATE TRIGGER personal_expense_vat_snapshot_immutable
  BEFORE UPDATE ON personal_expense
  FOR EACH ROW
  EXECUTE FUNCTION prevent_personal_expense_vat_snapshot_mutation();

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
