ALTER TABLE statement_transaction
  DROP CONSTRAINT IF EXISTS statement_transaction_provider_check;

ALTER TABLE statement_transaction
  ADD CONSTRAINT statement_transaction_provider_check
  CHECK (provider IN ('revolut', 'csv'));
