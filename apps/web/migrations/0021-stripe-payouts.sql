CREATE TABLE stripe_payout_batch (
  id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id),
  payout_id text NOT NULL CHECK (btrim(payout_id) <> ''),
  payout_date date NOT NULL,
  currency text NOT NULL CHECK (currency IN ('GBP', 'EUR', 'USD')),
  gross_sales_minor_units bigint NOT NULL CHECK (gross_sales_minor_units >= 0),
  refunds_minor_units bigint NOT NULL CHECK (refunds_minor_units >= 0),
  fees_minor_units bigint NOT NULL CHECK (fees_minor_units >= 0),
  net_minor_units bigint NOT NULL CHECK (net_minor_units > 0),
  transaction_count integer NOT NULL CHECK (transaction_count > 0),
  items jsonb NOT NULL,
  batch_hash text NOT NULL,
  source_file_hash text NOT NULL,
  imported_by text NOT NULL REFERENCES "user"(id),
  imported_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (gross_sales_minor_units - refunds_minor_units - fees_minor_units = net_minor_units),
  UNIQUE (company_id, payout_id),
  UNIQUE (company_id, id)
);

CREATE INDEX stripe_payout_batch_company_date_idx
ON stripe_payout_batch(company_id, payout_date DESC);

CREATE TABLE stripe_payout_match (
  id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id),
  batch_id text NOT NULL,
  transaction_id text NOT NULL,
  evidence_hash text NOT NULL,
  approved_by text NOT NULL REFERENCES "user"(id),
  approved_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  approval_id text NOT NULL CHECK (btrim(approval_id) <> ''),
  active boolean NOT NULL DEFAULT true,
  UNIQUE (company_id, approved_by, approval_id),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, batch_id) REFERENCES stripe_payout_batch(company_id, id),
  FOREIGN KEY (company_id, transaction_id) REFERENCES statement_transaction(company_id, id)
);

CREATE UNIQUE INDEX stripe_payout_match_active_tx_idx
ON stripe_payout_match(company_id, transaction_id)
WHERE active;

CREATE UNIQUE INDEX stripe_payout_match_active_batch_idx
ON stripe_payout_match(company_id, batch_id)
WHERE active;

CREATE VIEW active_stripe_payout_match AS
SELECT m.id, m.company_id, m.batch_id, m.transaction_id, m.evidence_hash,
       m.approved_by, m.approved_at, m.approval_id,
       b.payout_id, b.payout_date, b.currency,
       b.gross_sales_minor_units, b.refunds_minor_units, b.fees_minor_units,
       b.net_minor_units, b.transaction_count
FROM stripe_payout_match m
JOIN stripe_payout_batch b ON b.company_id = m.company_id AND b.id = m.batch_id
WHERE m.active;

CREATE TABLE stripe_payout_match_reversal (
  id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id),
  match_id text NOT NULL,
  batch_id text NOT NULL,
  transaction_id text NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  reversed_by text NOT NULL REFERENCES "user"(id),
  reversed_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (company_id, match_id) REFERENCES stripe_payout_match(company_id, id),
  FOREIGN KEY (company_id, transaction_id) REFERENCES statement_transaction(company_id, id)
);

CREATE INDEX stripe_payout_match_reversal_tx_idx
ON stripe_payout_match_reversal(company_id, transaction_id, reversed_at DESC);

CREATE FUNCTION prevent_stripe_payout_match_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Stripe payout matches are immutable';
  END IF;
  IF OLD.id <> NEW.id
    OR OLD.company_id <> NEW.company_id
    OR OLD.batch_id <> NEW.batch_id
    OR OLD.transaction_id <> NEW.transaction_id
    OR OLD.evidence_hash <> NEW.evidence_hash
    OR OLD.approved_by <> NEW.approved_by
    OR OLD.approved_at <> NEW.approved_at
    OR OLD.approval_id <> NEW.approval_id
    OR (NOT OLD.active AND NEW.active)
  THEN
    RAISE EXCEPTION 'Stripe payout matches can only be deactivated by reversal';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER stripe_payout_match_immutable
BEFORE UPDATE OR DELETE ON stripe_payout_match
FOR EACH ROW EXECUTE FUNCTION prevent_stripe_payout_match_mutation();

CREATE TRIGGER stripe_payout_match_reversal_immutable
BEFORE UPDATE OR DELETE ON stripe_payout_match_reversal
FOR EACH ROW EXECUTE FUNCTION prevent_reversal_history_mutation();
