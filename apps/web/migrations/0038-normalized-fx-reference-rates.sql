-- Replace the 3-currency wide ECB rate table with a normalized, immutable
-- reference-rate observation store supporting all ISO 4217 currencies published
-- by ECB (or future FX sources) without precomputed/rounded cross-rates.
CREATE TABLE fx_reference_rate (
  source text NOT NULL CHECK (source ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),
  rate_date date NOT NULL,
  base_currency text NOT NULL CHECK (base_currency ~ '^[A-Z]{3}$'),
  quote_currency text NOT NULL CHECK (quote_currency ~ '^[A-Z]{3}$'),
  rate numeric NOT NULL CHECK (
    rate > 0
    AND rate <> 'NaN'::numeric
    AND rate < 'Infinity'::numeric
  ),
  source_url text NOT NULL CHECK (btrim(source_url) <> ''),
  fetched_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (source, rate_date, base_currency, quote_currency),
  CHECK (base_currency <> quote_currency)
);

-- Preserve raw published EUR -> GBP observations from the legacy table so offline
-- installations retain historical FX evidence across upgrades. Do not migrate legacy
-- gbp_per_usd or usd_per_eur because earlier migrations derived some of those via
-- six-decimal rounding.
INSERT INTO fx_reference_rate (
  source,
  rate_date,
  base_currency,
  quote_currency,
  rate,
  source_url,
  fetched_at
)
SELECT
  'ecb',
  rate_date,
  'EUR',
  'GBP',
  gbp_per_eur::numeric,
  source_url,
  imported_at
FROM ecb_reference_rate
WHERE gbp_per_eur ~ '^(0|[1-9][0-9]*)(\.[0-9]+)?$'
  AND gbp_per_eur::numeric > 0
  AND btrim(source_url) <> ''
ON CONFLICT (source, rate_date, base_currency, quote_currency) DO NOTHING;

-- Fresh refresh metadata ensures the full multi-currency ECB archive is fetched
-- on first online use rather than letting legacy GBP/USD-only latest_date suppress backfill.
CREATE TABLE fx_reference_rate_refresh (
  source text PRIMARY KEY CHECK (source ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),
  source_url text NOT NULL CHECK (btrim(source_url) <> ''),
  last_attempt_at timestamptz,
  last_success_at timestamptz,
  latest_date date
);

DROP TABLE IF EXISTS ecb_reference_rate;
DROP TABLE IF EXISTS ecb_reference_rate_refresh;
