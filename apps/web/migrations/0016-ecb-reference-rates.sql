CREATE TABLE ecb_reference_rate (
  rate_date date PRIMARY KEY,
  gbp_per_eur text NOT NULL CHECK (gbp_per_eur ~ '^(0|[1-9][0-9]*)(\.[0-9]+)?$' AND gbp_per_eur::numeric > 0),
  source_url text NOT NULL,
  imported_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE ecb_reference_rate_refresh (
  source_url text PRIMARY KEY,
  last_attempt_at timestamptz,
  last_success_at timestamptz,
  latest_date date
);
