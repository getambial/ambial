-- Persist dismissed receipt-to-transaction match suggestions so false positives do not resurface.

ALTER TABLE receipt
  ADD CONSTRAINT receipt_company_identity UNIQUE (company_id, id);

CREATE TABLE receipt_match_dismissal (
  company_id text NOT NULL REFERENCES company(id),
  receipt_id text NOT NULL,
  transaction_id text NOT NULL,
  dismissed_by text NOT NULL REFERENCES "user"(id),
  dismissed_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (company_id, receipt_id, transaction_id),
  FOREIGN KEY (company_id, receipt_id) REFERENCES receipt(company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, transaction_id) REFERENCES statement_transaction(company_id, id) ON DELETE CASCADE
);

CREATE INDEX receipt_match_dismissal_company_receipt_idx
  ON receipt_match_dismissal(company_id, receipt_id);
