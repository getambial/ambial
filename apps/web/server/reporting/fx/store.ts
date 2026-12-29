import "server-only";

import type { ReportingRate } from "@ambial/core/reporting";
import type { Pool, PoolClient } from "pg";
import { ECB_FETCH_TIMEOUT_MS, ECB_HISTORY_URL, fetchEcbHistory, isRateDate } from "./ecb";

const REFRESH_INTERVAL = "6 hours";

// Waiters block on a transaction-scoped lock bounded by lock_timeout; SQLSTATE 55P03 (lock_not_available)
// is swallowed so callers fall back to stale cached rates if the singleflight refresher times out.
async function waitForRefresh(client: PoolClient) {
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('lock_timeout', $1, true)", [
      `${ECB_FETCH_TIMEOUT_MS}ms`,
    ]);
    await client.query(
      "SELECT pg_advisory_xact_lock('ecb_reference_rate_refresh'::regclass::oid::bigint)",
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    if (!(error instanceof Error && "code" in error && error.code === "55P03")) throw error;
  }
}

async function saveRates(client: PoolClient, rates: ReportingRate[]) {
  const byDate = new Map<
    string,
    { date: string; gbpPerEur?: string; gbpPerUsd: string | null; sourceUrl: string }
  >();
  for (const rate of rates) {
    const entry = byDate.get(rate.date) ?? {
      date: rate.date,
      gbpPerUsd: null,
      sourceUrl: rate.sourceUrl,
    };
    if (rate.currency === "EUR") entry.gbpPerEur = rate.baseUnitsPerUnit;
    else if (rate.currency === "USD") entry.gbpPerUsd = rate.baseUnitsPerUnit;
    byDate.set(rate.date, entry);
  }
  const rows = [...byDate.values()].filter((row) => row.gbpPerEur);
  if (!rows.length) return;
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO ecb_reference_rate(rate_date, gbp_per_eur, gbp_per_usd, source_url)
       SELECT date::date, "gbpPerEur", "gbpPerUsd", "sourceUrl" FROM jsonb_to_recordset($1::jsonb)
         AS rate(date text, "gbpPerEur" text, "gbpPerUsd" text, "sourceUrl" text)
       ON CONFLICT (rate_date) DO UPDATE
         SET gbp_per_usd = coalesce(ecb_reference_rate.gbp_per_usd, EXCLUDED.gbp_per_usd)`,
      [JSON.stringify(rows)],
    );
    await client.query(
      "UPDATE ecb_reference_rate_refresh SET last_success_at = CURRENT_TIMESTAMP, latest_date = (SELECT max(rate_date) FROM ecb_reference_rate) WHERE source_url = $1",
      [ECB_HISTORY_URL],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

export function ecbRateStore(
  database: Pool,
  fetchRates: () => Promise<ReportingRate[]> = fetchEcbHistory,
) {
  return {
    async loadEcbRates(from: string, to: string): Promise<ReportingRate[]> {
      if (!isRateDate(from) || !isRateDate(to) || from > to)
        throw new TypeError("ECB rate range must use valid ordered calendar dates.");
      const client = await database.connect();
      let locked = false;
      try {
        const lock = await client.query<{ locked: boolean }>(
          "SELECT pg_try_advisory_lock('ecb_reference_rate_refresh'::regclass::oid::bigint) AS locked",
        );
        locked = lock.rows[0]?.locked ?? false;
        if (locked) {
          await client.query(
            "INSERT INTO ecb_reference_rate_refresh(source_url) VALUES($1) ON CONFLICT DO NOTHING",
            [ECB_HISTORY_URL],
          );
          const refresh = await client.query(
            `UPDATE ecb_reference_rate_refresh SET last_attempt_at = CURRENT_TIMESTAMP WHERE source_url = $1
               AND (latest_date IS NULL OR latest_date < $2::date)
               AND (last_attempt_at IS NULL OR last_attempt_at <= CURRENT_TIMESTAMP - $3::interval)
             RETURNING source_url`,
            [ECB_HISTORY_URL, to, REFRESH_INTERVAL],
          );
          if (refresh.rowCount) {
            let rates: ReportingRate[] | undefined;
            try {
              rates = await fetchRates();
            } catch {
              // A publication outage must not remove previously imported reference evidence.
            }
            if (rates?.length) await saveRates(client, rates);
          }
        } else {
          const cached = await client.query<{ sufficient: boolean }>(
            "SELECT latest_date >= $2::date AS sufficient FROM ecb_reference_rate_refresh WHERE source_url = $1",
            [ECB_HISTORY_URL, to],
          );
          if (!cached.rows[0]?.sufficient) await waitForRefresh(client);
        }
        const result = await client.query<{
          date: string;
          gbp_per_eur: string;
          gbp_per_usd: string | null;
          source_url: string;
        }>(
          "SELECT rate_date::text AS date, gbp_per_eur, gbp_per_usd, source_url FROM ecb_reference_rate WHERE rate_date BETWEEN $1::date AND $2::date ORDER BY rate_date",
          [from, to],
        );
        return result.rows.flatMap((row): ReportingRate[] => [
          {
            date: row.date,
            currency: "EUR",
            baseCurrency: "GBP",
            baseUnitsPerUnit: row.gbp_per_eur,
            sourceUrl: row.source_url,
          },
          ...(row.gbp_per_usd
            ? [
                {
                  date: row.date,
                  currency: "USD" as const,
                  baseCurrency: "GBP" as const,
                  baseUnitsPerUnit: row.gbp_per_usd,
                  sourceUrl: row.source_url,
                },
              ]
            : []),
        ]);
      } finally {
        let destroy = false;
        try {
          if (locked)
            await client.query(
              "SELECT pg_advisory_unlock('ecb_reference_rate_refresh'::regclass::oid::bigint)",
            );
        } catch {
          destroy = true;
        } finally {
          client.release(destroy);
        }
      }
    },
  };
}
