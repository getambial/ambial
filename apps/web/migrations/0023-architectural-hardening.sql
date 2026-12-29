-- 1. Drop unused duplicate unique constraint on statement_transaction(company_id, id) (FKs already bind to statement_transaction_company_id_id_idx).
ALTER TABLE statement_transaction
  DROP CONSTRAINT IF EXISTS statement_transaction_company_identity;

-- 2. Store derived GBP per USD cross-rate alongside GBP per EUR in ecb_reference_rate for USD -> GBP sterling valuation.
ALTER TABLE ecb_reference_rate
  ADD COLUMN IF NOT EXISTS gbp_per_usd text
  CHECK (gbp_per_usd IS NULL OR (gbp_per_usd ~ '^(0|[1-9][0-9]*)(\.[0-9]+)?$' AND gbp_per_usd::numeric > 0));
