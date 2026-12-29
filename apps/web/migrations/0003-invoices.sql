CREATE TABLE invoice (
  id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  terms jsonb NOT NULL,
  number text,
  share_token text UNIQUE,
  issued_from_version integer,
  issued_by text REFERENCES "user"(id),
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (company_id, number),
  CHECK ((number IS NULL AND share_token IS NULL AND issued_from_version IS NULL AND issued_by IS NULL AND NOT (terms ? 'issuedAt'))
    OR (number IS NOT NULL AND share_token IS NOT NULL AND issued_from_version IS NOT NULL AND issued_by IS NOT NULL AND terms ? 'issuedAt'))
);
CREATE INDEX invoice_company_idx ON invoice(company_id, created_at);

CREATE TABLE invoice_sequence (
  company_id text PRIMARY KEY REFERENCES company(id),
  last_number integer NOT NULL CHECK (last_number > 0)
);

CREATE TABLE billing_customer (
  company_id text NOT NULL REFERENCES company(id),
  id text NOT NULL,
  details jsonb NOT NULL,
  PRIMARY KEY (company_id, id)
);

CREATE TABLE company_billing (
  company_id text PRIMARY KEY REFERENCES company(id),
  details jsonb NOT NULL
);
