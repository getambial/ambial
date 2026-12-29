ALTER TABLE invoice ADD CONSTRAINT invoice_company_identity UNIQUE (company_id, id);
ALTER TABLE statement_transaction ADD CONSTRAINT statement_transaction_company_identity UNIQUE (company_id, id);

CREATE TABLE invoice_payment_match (
  transaction_id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id),
  invoice_id text NOT NULL UNIQUE,
  evidence_hash text NOT NULL,
  invoice_version integer NOT NULL CHECK (invoice_version > 0),
  approved_by text NOT NULL REFERENCES "user"(id),
  approved_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (company_id, transaction_id) REFERENCES statement_transaction(company_id, id),
  FOREIGN KEY (company_id, invoice_id) REFERENCES invoice(company_id, id)
);
CREATE INDEX invoice_payment_match_company_idx ON invoice_payment_match(company_id);
