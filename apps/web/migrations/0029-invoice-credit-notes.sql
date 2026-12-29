-- Immutable sequential credit notes linked to issued invoices.
-- Preserves HMRC VAT audit trail (reversing an issued invoice via a credit note rather than mutating it).

CREATE TABLE credit_note_sequence (
  company_id text PRIMARY KEY REFERENCES company(id),
  last_number integer NOT NULL CHECK (last_number >= 1)
);

CREATE TABLE invoice_credit_note (
  id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id),
  invoice_id text NOT NULL,
  number text NOT NULL CHECK (btrim(number) <> ''),
  share_token text NOT NULL UNIQUE CHECK (share_token ~ '^[a-f0-9]{64}$'),
  issue_date date NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  currency text NOT NULL CHECK (currency IN ('GBP', 'EUR', 'USD')),
  gross_minor_units bigint NOT NULL CHECK (gross_minor_units > 0),
  net_minor_units bigint NOT NULL CHECK (net_minor_units >= 0),
  tax_minor_units bigint NOT NULL CHECK (tax_minor_units >= 0),
  CHECK (net_minor_units + tax_minor_units = gross_minor_units),
  terms jsonb NOT NULL,
  issued_by text NOT NULL REFERENCES "user"(id),
  issued_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (company_id, invoice_id),
  UNIQUE (company_id, number),
  FOREIGN KEY (company_id, invoice_id) REFERENCES invoice(company_id, id)
);

CREATE INDEX invoice_credit_note_company_date_idx
ON invoice_credit_note(company_id, issue_date);

CREATE FUNCTION prevent_invoice_credit_note_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Issued credit notes are immutable';
END;
$$;

CREATE TRIGGER invoice_credit_note_immutable
BEFORE UPDATE OR DELETE ON invoice_credit_note
FOR EACH ROW EXECUTE FUNCTION prevent_invoice_credit_note_mutation();
