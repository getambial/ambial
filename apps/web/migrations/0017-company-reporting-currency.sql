ALTER TABLE company
  ADD COLUMN reporting_currency text NOT NULL DEFAULT 'GBP'
    CHECK (reporting_currency IN ('GBP'));
