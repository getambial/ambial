-- Company-scoped recurring invoice schedules and idempotent occurrence run history.

CREATE TABLE recurring_invoice_schedule (
  id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 120),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'completed')),
  cadence text NOT NULL CHECK (cadence IN ('monthly', 'quarterly', 'yearly')),
  action_mode text NOT NULL DEFAULT 'draft' CHECK (action_mode IN ('draft', 'issue', 'issue_and_email')),
  anchor_date date NOT NULL,
  end_date date CHECK (end_date IS NULL OR end_date >= anchor_date),
  anchor_base_index integer NOT NULL DEFAULT 0 CHECK (anchor_base_index >= 0),
  next_occurrence_index integer NOT NULL DEFAULT 0 CHECK (next_occurrence_index >= anchor_base_index),
  next_run_date date,
  payment_terms_days integer NOT NULL DEFAULT 30 CHECK (payment_terms_days BETWEEN 0 AND 365),
  recipient_email text CHECK (recipient_email IS NULL OR (btrim(recipient_email) <> '' AND length(recipient_email) <= 320)),
  email_note text CHECK (email_note IS NULL OR length(email_note) <= 2000),
  template_terms jsonb NOT NULL,
  last_run_at timestamptz,
  last_error text CHECK (last_error IS NULL OR length(last_error) <= 1000),
  created_by text NOT NULL REFERENCES "user"(id),
  authorized_by text NOT NULL REFERENCES "user"(id),
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (company_id, id),
  CHECK (
    (status = 'completed' AND next_run_date IS NULL)
    OR (status IN ('active', 'paused') AND next_run_date IS NOT NULL)
  ),
  CHECK (action_mode <> 'issue_and_email' OR recipient_email IS NOT NULL)
);

CREATE INDEX recurring_invoice_schedule_due_idx
  ON recurring_invoice_schedule (status, next_run_date)
  WHERE status = 'active' AND next_run_date IS NOT NULL;

CREATE INDEX recurring_invoice_schedule_company_idx
  ON recurring_invoice_schedule (company_id, created_at DESC, id DESC);

CREATE TABLE recurring_invoice_run (
  id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  schedule_id text NOT NULL,
  occurrence_index integer NOT NULL CHECK (occurrence_index >= 0),
  scheduled_date date NOT NULL,
  invoice_id text,
  status text NOT NULL CHECK (status IN ('created_draft', 'issued', 'emailed', 'failed')),
  error_message text CHECK (error_message IS NULL OR length(error_message) <= 1000),
  triggered_by text NOT NULL REFERENCES "user"(id),
  ran_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (company_id, schedule_id, occurrence_index),
  FOREIGN KEY (company_id, schedule_id)
    REFERENCES recurring_invoice_schedule(company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, invoice_id)
    REFERENCES invoice(company_id, id) ON DELETE SET NULL (invoice_id)
);

CREATE INDEX recurring_invoice_run_schedule_idx
  ON recurring_invoice_run (company_id, schedule_id, ran_at DESC, id DESC);
