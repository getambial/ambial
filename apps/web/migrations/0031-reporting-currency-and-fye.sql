-- Widen company.reporting_currency to all supported app currencies and add configurable financial year end.
ALTER TABLE company
  DROP CONSTRAINT IF EXISTS company_reporting_currency_check;

ALTER TABLE company
  ADD CONSTRAINT company_reporting_currency_check
    CHECK (reporting_currency IN ('GBP', 'EUR', 'USD')),
  ADD COLUMN IF NOT EXISTS financial_year_end_month smallint NOT NULL DEFAULT 12
    CHECK (financial_year_end_month BETWEEN 1 AND 12),
  ADD COLUMN IF NOT EXISTS financial_year_end_day smallint NOT NULL DEFAULT 31
    CHECK (financial_year_end_day BETWEEN 1 AND 31),
  ADD CONSTRAINT company_financial_year_end_valid_date
    CHECK (
      (financial_year_end_month IN (1, 3, 5, 7, 8, 10, 12) AND financial_year_end_day <= 31)
      OR (financial_year_end_month IN (4, 6, 9, 11) AND financial_year_end_day <= 30)
      OR (financial_year_end_month = 2 AND financial_year_end_day <= 29)
    );

-- Store raw ECB USD-per-EUR rate alongside GBP-per-EUR so any GBP/EUR/USD reporting currency can be valued cleanly.
ALTER TABLE ecb_reference_rate
  ADD COLUMN IF NOT EXISTS usd_per_eur text
    CHECK (usd_per_eur IS NULL OR (usd_per_eur ~ '^(0|[1-9][0-9]*)(\.[0-9]+)?$' AND usd_per_eur::numeric > 0));

UPDATE ecb_reference_rate
  SET usd_per_eur = trim(trailing '.' FROM trim(trailing '0' FROM round(gbp_per_eur::numeric / gbp_per_usd::numeric, 6)::text))
  WHERE gbp_per_usd IS NOT NULL
    AND usd_per_eur IS NULL
    AND round(gbp_per_eur::numeric / gbp_per_usd::numeric, 6) > 0;
