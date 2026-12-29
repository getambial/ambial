CREATE TABLE receipt (
  id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id),
  file_name text NOT NULL CHECK (length(file_name) BETWEEN 1 AND 255),
  content_type text NOT NULL CHECK (content_type IN ('application/pdf', 'image/jpeg', 'image/png')),
  file_hash text NOT NULL,
  file_bytes bytea NOT NULL CHECK (octet_length(file_bytes) BETWEEN 1 AND 5242880),
  uploaded_by text NOT NULL REFERENCES "user"(id),
  uploaded_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  transaction_id text,
  UNIQUE (company_id, file_hash),
  FOREIGN KEY (company_id, transaction_id) REFERENCES statement_transaction(company_id, id)
);
CREATE INDEX receipt_company_uploaded_idx ON receipt(company_id, uploaded_at DESC);
CREATE INDEX receipt_company_transaction_idx ON receipt(company_id, transaction_id);

CREATE TABLE receipt_link_event (
  id text PRIMARY KEY,
  receipt_id text NOT NULL REFERENCES receipt(id),
  changed_by text NOT NULL REFERENCES "user"(id),
  changed_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  previous_transaction_id text REFERENCES statement_transaction(id),
  transaction_id text REFERENCES statement_transaction(id)
);
