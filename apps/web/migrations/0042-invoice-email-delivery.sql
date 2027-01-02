-- Audit log of outbound invoice and credit-note emails (with PDF attachments).

ALTER TABLE invoice_credit_note
  ADD CONSTRAINT invoice_credit_note_company_invoice_id_key UNIQUE (company_id, invoice_id, id);

CREATE TABLE invoice_email_delivery (
  id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  invoice_id text NOT NULL,
  credit_note_id text,
  document_kind text NOT NULL CHECK (document_kind IN ('invoice', 'credit_note')),
  document_number text NOT NULL CHECK (btrim(document_number) <> ''),
  recipient_email text NOT NULL CHECK (btrim(recipient_email) <> '' AND length(recipient_email) <= 320),
  subject text NOT NULL CHECK (btrim(subject) <> '' AND length(subject) <= 300),
  message_note text CHECK (message_note IS NULL OR length(message_note) <= 2000),
  status text NOT NULL CHECK (status IN ('pending', 'sent', 'failed')),
  provider text NOT NULL CHECK (provider IN ('smtp', 'resend')),
  provider_message_id text,
  error_message text CHECK (error_message IS NULL OR length(error_message) <= 1000),
  sent_by text NOT NULL REFERENCES "user"(id),
  sent_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (company_id, invoice_id)
    REFERENCES invoice(company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, invoice_id, credit_note_id)
    REFERENCES invoice_credit_note(company_id, invoice_id, id) ON DELETE CASCADE,
  CHECK (
    (document_kind = 'invoice' AND credit_note_id IS NULL)
    OR (document_kind = 'credit_note' AND credit_note_id IS NOT NULL)
  )
);

CREATE INDEX invoice_email_delivery_invoice_idx
  ON invoice_email_delivery (company_id, invoice_id, sent_at DESC, id DESC);
