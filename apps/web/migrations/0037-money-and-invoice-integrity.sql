-- Add canonical monetary columns to invoice (eliminating JSONB * 100 / / 100 SQL math)
-- and widen all 13 currency CHECK constraints from GBP/EUR/USD to ISO 4217 3-letter codes.

ALTER TABLE invoice
  ADD COLUMN currency text,
  ADD COLUMN gross_minor_units numeric,
  ADD COLUMN net_minor_units numeric,
  ADD COLUMN tax_minor_units numeric;

-- Normalise any legacy pre-currency invoice snapshots and backfill exact minor units
-- respecting 0-, 2-, and 3-decimal ISO 4217 currencies.
UPDATE invoice
SET terms = CASE
      WHEN terms ? 'currency' THEN terms
      ELSE jsonb_set(terms, '{currency}', '"GBP"'::jsonb, true)
    END,
    currency = coalesce(terms->>'currency', 'GBP'),
    gross_minor_units = round(
      (terms->>'amount')::numeric * CASE
        WHEN coalesce(terms->>'currency', 'GBP') IN ('CLP', 'ISK', 'JPY', 'KRW', 'VND') THEN 1
        WHEN coalesce(terms->>'currency', 'GBP') IN ('BHD', 'JOD', 'KWD', 'OMR', 'TND') THEN 1000
        ELSE 100
      END
    ),
    net_minor_units = round(
      coalesce(terms->>'netAmount', terms->>'amount')::numeric * CASE
        WHEN coalesce(terms->>'currency', 'GBP') IN ('CLP', 'ISK', 'JPY', 'KRW', 'VND') THEN 1
        WHEN coalesce(terms->>'currency', 'GBP') IN ('BHD', 'JOD', 'KWD', 'OMR', 'TND') THEN 1000
        ELSE 100
      END
    ),
    tax_minor_units = round(
      coalesce(terms->>'taxAmount', '0')::numeric * CASE
        WHEN coalesce(terms->>'currency', 'GBP') IN ('CLP', 'ISK', 'JPY', 'KRW', 'VND') THEN 1
        WHEN coalesce(terms->>'currency', 'GBP') IN ('BHD', 'JOD', 'KWD', 'OMR', 'TND') THEN 1000
        ELSE 100
      END
    );

ALTER TABLE invoice
  ALTER COLUMN currency SET NOT NULL,
  ALTER COLUMN gross_minor_units SET NOT NULL,
  ALTER COLUMN net_minor_units SET NOT NULL,
  ALTER COLUMN tax_minor_units SET NOT NULL,
  ADD CONSTRAINT invoice_currency_check
    CHECK (currency ~ '^[A-Z]{3}$'),
  ADD CONSTRAINT invoice_gross_minor_units_check
    CHECK (gross_minor_units > 0 AND gross_minor_units < 'Infinity'::numeric AND scale(gross_minor_units) = 0),
  ADD CONSTRAINT invoice_net_minor_units_check
    CHECK (net_minor_units >= 0 AND net_minor_units < 'Infinity'::numeric AND scale(net_minor_units) = 0),
  ADD CONSTRAINT invoice_tax_minor_units_check
    CHECK (tax_minor_units >= 0 AND tax_minor_units < 'Infinity'::numeric AND scale(tax_minor_units) = 0),
  ADD CONSTRAINT invoice_net_plus_tax_equals_gross
    CHECK (net_minor_units + tax_minor_units = gross_minor_units);

-- Widen all 13 existing GBP/EUR/USD currency CHECK constraints to ISO 4217 3-letter codes.
ALTER TABLE statement_transaction
  DROP CONSTRAINT IF EXISTS statement_transaction_currency_check,
  ADD CONSTRAINT statement_transaction_currency_check CHECK (currency ~ '^[A-Z]{3}$');

ALTER TABLE statement_expense
  DROP CONSTRAINT IF EXISTS statement_expense_currency_check,
  ADD CONSTRAINT statement_expense_currency_check CHECK (currency ~ '^[A-Z]{3}$');

ALTER TABLE director_loan_advance
  DROP CONSTRAINT IF EXISTS director_loan_advance_currency_check,
  ADD CONSTRAINT director_loan_advance_currency_check CHECK (currency ~ '^[A-Z]{3}$');

ALTER TABLE director_loan_repayment
  DROP CONSTRAINT IF EXISTS director_loan_repayment_currency_check,
  ADD CONSTRAINT director_loan_repayment_currency_check CHECK (currency ~ '^[A-Z]{3}$');

ALTER TABLE personal_expense
  DROP CONSTRAINT IF EXISTS personal_expense_currency_check,
  ADD CONSTRAINT personal_expense_currency_check CHECK (currency ~ '^[A-Z]{3}$');

ALTER TABLE statement_expense_reversal
  DROP CONSTRAINT IF EXISTS statement_expense_reversal_currency_check,
  ADD CONSTRAINT statement_expense_reversal_currency_check CHECK (currency ~ '^[A-Z]{3}$');

ALTER TABLE statement_treatment
  DROP CONSTRAINT IF EXISTS statement_treatment_currency_check,
  ADD CONSTRAINT statement_treatment_currency_check CHECK (currency ~ '^[A-Z]{3}$');

ALTER TABLE company_opening_balance
  DROP CONSTRAINT IF EXISTS company_opening_balance_currency_check,
  ADD CONSTRAINT company_opening_balance_currency_check CHECK (currency ~ '^[A-Z]{3}$');

ALTER TABLE stripe_payout_batch
  DROP CONSTRAINT IF EXISTS stripe_payout_batch_currency_check,
  ADD CONSTRAINT stripe_payout_batch_currency_check CHECK (currency ~ '^[A-Z]{3}$');

ALTER TABLE invoice_credit_note
  DROP CONSTRAINT IF EXISTS invoice_credit_note_currency_check,
  DROP CONSTRAINT IF EXISTS invoice_credit_note_gross_minor_units_check,
  DROP CONSTRAINT IF EXISTS invoice_credit_note_net_minor_units_check,
  DROP CONSTRAINT IF EXISTS invoice_credit_note_tax_minor_units_check,
  ALTER COLUMN gross_minor_units TYPE numeric USING gross_minor_units::numeric,
  ALTER COLUMN net_minor_units TYPE numeric USING net_minor_units::numeric,
  ALTER COLUMN tax_minor_units TYPE numeric USING tax_minor_units::numeric,
  ADD CONSTRAINT invoice_credit_note_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  ADD CONSTRAINT invoice_credit_note_gross_minor_units_check
    CHECK (gross_minor_units > 0 AND gross_minor_units < 'Infinity'::numeric AND scale(gross_minor_units) = 0),
  ADD CONSTRAINT invoice_credit_note_net_minor_units_check
    CHECK (net_minor_units >= 0 AND net_minor_units < 'Infinity'::numeric AND scale(net_minor_units) = 0),
  ADD CONSTRAINT invoice_credit_note_tax_minor_units_check
    CHECK (tax_minor_units >= 0 AND tax_minor_units < 'Infinity'::numeric AND scale(tax_minor_units) = 0);

ALTER TABLE company
  DROP CONSTRAINT IF EXISTS company_reporting_currency_check,
  ADD CONSTRAINT company_reporting_currency_check CHECK (reporting_currency ~ '^[A-Z]{3}$');

ALTER TABLE bank_connection_account
  DROP CONSTRAINT IF EXISTS bank_connection_account_currency_check,
  ADD CONSTRAINT bank_connection_account_currency_check CHECK (currency ~ '^[A-Z]{3}$');

ALTER TABLE bank_account_balance_observation
  DROP CONSTRAINT IF EXISTS bank_account_balance_observation_currency_check,
  ADD CONSTRAINT bank_account_balance_observation_currency_check CHECK (currency ~ '^[A-Z]{3}$');
