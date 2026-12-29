-- Company VAT registration settings and per-expense VAT breakdown columns.

ALTER TABLE company
  ADD COLUMN vat_registered boolean NOT NULL DEFAULT false,
  ADD COLUMN vat_effective_from date,
  ADD CONSTRAINT company_vat_effective_from_requires_registered
    CHECK (vat_registered OR vat_effective_from IS NULL),
  ADD CONSTRAINT company_vat_requires_country
    CHECK (NOT vat_registered OR country_code IS NOT NULL);

ALTER TABLE statement_expense
  ADD COLUMN vat_rate_id text,
  ADD COLUMN net_minor_units text CHECK (net_minor_units IS NULL OR net_minor_units ~ '^[0-9]+$'),
  ADD COLUMN vat_minor_units text CHECK (vat_minor_units IS NULL OR vat_minor_units ~ '^[0-9]+$'),
  ADD COLUMN reverse_charge_vat_minor_units text
    CHECK (reverse_charge_vat_minor_units IS NULL OR reverse_charge_vat_minor_units ~ '^[0-9]+$'),
  ADD CONSTRAINT statement_expense_vat_fields_all_or_none
    CHECK (num_nonnulls(vat_rate_id, net_minor_units, vat_minor_units, reverse_charge_vat_minor_units) IN (0, 4)),
  ADD CONSTRAINT statement_expense_net_plus_vat_equals_gross
    CHECK (vat_rate_id IS NULL OR (net_minor_units::numeric + vat_minor_units::numeric = minor_units::numeric));

CREATE OR REPLACE VIEW current_statement_expense AS
SELECT e.transaction_id, e.company_id, e.evidence_hash,
  COALESCE(h.to_category, e.category) AS category,
  e.currency, e.minor_units, e.expense_date, e.description,
  e.approved_by, e.approved_at, e.expense_description,
  e.category AS original_category,
  COALESCE(h.revision, 0) AS category_revision,
  e.vat_rate_id, e.net_minor_units, e.vat_minor_units, e.reverse_charge_vat_minor_units
FROM statement_expense e
LEFT JOIN LATERAL (
  SELECT to_category, revision
  FROM statement_expense_category_change h
  WHERE h.company_id = e.company_id AND h.transaction_id = e.transaction_id
  ORDER BY h.revision DESC LIMIT 1
) h ON true
WHERE e.active;

ALTER TABLE personal_expense
  ADD COLUMN vat_rate_id text,
  ADD COLUMN net_minor_units numeric CHECK (net_minor_units IS NULL OR (net_minor_units >= 0 AND scale(net_minor_units) = 0)),
  ADD COLUMN vat_minor_units numeric CHECK (vat_minor_units IS NULL OR (vat_minor_units >= 0 AND scale(vat_minor_units) = 0)),
  ADD COLUMN reverse_charge_vat_minor_units numeric
    CHECK (reverse_charge_vat_minor_units IS NULL OR (reverse_charge_vat_minor_units >= 0 AND scale(reverse_charge_vat_minor_units) = 0)),
  ADD CONSTRAINT personal_expense_vat_fields_all_or_none
    CHECK (num_nonnulls(vat_rate_id, net_minor_units, vat_minor_units, reverse_charge_vat_minor_units) IN (0, 4)),
  ADD CONSTRAINT personal_expense_net_plus_vat_equals_gross
    CHECK (vat_rate_id IS NULL OR (net_minor_units + vat_minor_units = minor_units));
