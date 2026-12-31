-- Preserve original VAT rate and monetary breakdown on immutable expense reversals
-- so re-approving a reversed expense without VAT never erases historical VAT audit records.

ALTER TABLE statement_expense_reversal
  ADD COLUMN IF NOT EXISTS vat_rate_id text NULL,
  ADD COLUMN IF NOT EXISTS net_minor_units text NULL
    CHECK (net_minor_units IS NULL OR net_minor_units ~ '^[0-9]+$'),
  ADD COLUMN IF NOT EXISTS vat_minor_units text NULL
    CHECK (vat_minor_units IS NULL OR vat_minor_units ~ '^[0-9]+$'),
  ADD COLUMN IF NOT EXISTS reverse_charge_vat_minor_units text NULL
    CHECK (reverse_charge_vat_minor_units IS NULL OR reverse_charge_vat_minor_units ~ '^[0-9]+$'),
  ADD CONSTRAINT statement_expense_reversal_vat_fields_all_or_none
    CHECK (num_nonnulls(vat_rate_id, net_minor_units, vat_minor_units, reverse_charge_vat_minor_units) IN (0, 4)),
  ADD CONSTRAINT statement_expense_reversal_net_plus_vat_equals_gross
    CHECK (vat_rate_id IS NULL OR (net_minor_units::numeric + vat_minor_units::numeric = minor_units::numeric));
