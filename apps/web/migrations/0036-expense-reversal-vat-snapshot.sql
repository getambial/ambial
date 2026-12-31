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

-- Backfill recoverable VAT breakdowns from inactive statement_expense rows onto the exact
-- matching legacy reversal record before re-enabling the immutability trigger.
-- Compare approved_at truncated to milliseconds because Node's pg driver parses timestamptz
-- into JS Date objects when copying originally_approved_at during reversal.
ALTER TABLE statement_expense_reversal DISABLE TRIGGER statement_expense_reversal_immutable;

WITH latest_reversal AS (
  SELECT DISTINCT ON (company_id, transaction_id)
    id, company_id, transaction_id
  FROM statement_expense_reversal
  ORDER BY company_id, transaction_id, reversed_at DESC, id DESC
)
UPDATE statement_expense_reversal r
SET vat_rate_id = e.vat_rate_id,
    net_minor_units = e.net_minor_units,
    vat_minor_units = e.vat_minor_units,
    reverse_charge_vat_minor_units = e.reverse_charge_vat_minor_units
FROM latest_reversal lr
JOIN statement_expense e
  ON e.company_id = lr.company_id
 AND e.transaction_id = lr.transaction_id
WHERE r.id = lr.id
  AND r.vat_rate_id IS NULL
  AND e.active = false
  AND e.vat_rate_id IS NOT NULL
  AND e.approved_by = r.originally_approved_by
  AND date_trunc('milliseconds', e.approved_at) = date_trunc('milliseconds', r.originally_approved_at)
  AND e.minor_units = r.minor_units;

ALTER TABLE statement_expense_reversal ENABLE TRIGGER statement_expense_reversal_immutable;
