-- Accounting lock date per company with immutable lock/unlock audit history.
-- Blocks financial mutations dated on or before books_locked_through while preserving read/export access.

ALTER TABLE company ADD COLUMN books_locked_through date;

CREATE TABLE company_period_lock_event (
  id text PRIMARY KEY,
  company_id text NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  previous_lock_date date,
  new_lock_date date,
  reason text,
  changed_by text NOT NULL REFERENCES "user"(id),
  changed_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (previous_lock_date IS DISTINCT FROM new_lock_date),
  CHECK (reason IS NULL OR length(btrim(reason)) BETWEEN 1 AND 500),
  CHECK (
    previous_lock_date IS NULL
    OR (new_lock_date IS NOT NULL AND new_lock_date > previous_lock_date)
    OR reason IS NOT NULL
  )
);

CREATE INDEX company_period_lock_event_company_idx
ON company_period_lock_event(company_id, changed_at DESC, id DESC);

CREATE FUNCTION prevent_period_lock_event_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Period lock history is immutable';
END;
$$;

CREATE TRIGGER company_period_lock_event_immutable
BEFORE UPDATE OR DELETE ON company_period_lock_event
FOR EACH ROW EXECUTE FUNCTION prevent_period_lock_event_mutation();
