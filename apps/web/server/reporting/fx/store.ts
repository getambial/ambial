import "server-only";

import type { FxRateInput } from "@ambial/core/fx";
import type { ReportingRate } from "@ambial/core/reporting";
import type { Pool, PoolClient } from "pg";
import { type AppCurrency, isAppCurrency } from "../../../lib/currencies";
import {
  divideDecimals,
  ECB_FETCH_TIMEOUT_MS,
  ECB_HISTORY_URL,
  type EcbDailyRow,
  ecbRatesForTargetCurrency,
  fetchEcbDailyRows,
  isRateDate,
} from "./ecb";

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

function dailyRowsFromRates(rates: ReportingRate[]): EcbDailyRow[] {
  const byDate = new Map<
    string,
    {
      date: string;
      gbpPerEur?: string;
      gbpPerUsd: string | null;
      usdPerEur: string | null;
      sourceUrl: string;
    }
  >();
  for (const rate of rates) {
    const entry = byDate.get(rate.date) ?? {
      date: rate.date,
      gbpPerUsd: null,
      usdPerEur: null,
      sourceUrl: rate.sourceUrl,
    };
    if (rate.currency === "EUR" && rate.baseCurrency === "GBP") {
      entry.gbpPerEur = rate.baseUnitsPerUnit;
    } else if (rate.currency === "USD" && rate.baseCurrency === "GBP") {
      entry.gbpPerUsd = rate.baseUnitsPerUnit;
    } else if (rate.currency === "EUR" && rate.baseCurrency === "USD") {
      entry.usdPerEur = rate.baseUnitsPerUnit;
    }
    byDate.set(rate.date, entry);
  }
  const rows: EcbDailyRow[] = [];
  for (const entry of byDate.values()) {
    if (!entry.gbpPerEur) continue;
    const usdPerEur =
      entry.usdPerEur ??
      (entry.gbpPerUsd ? divideDecimals(entry.gbpPerEur, entry.gbpPerUsd, 6) : null);
    const gbpPerUsd =
      entry.gbpPerUsd ?? (usdPerEur ? divideDecimals(entry.gbpPerEur, usdPerEur, 6) : null);
    rows.push({
      date: entry.date,
      gbpPerEur: entry.gbpPerEur,
      gbpPerUsd,
      usdPerEur,
      sourceUrl: entry.sourceUrl,
    });
  }
  return rows;
}

async function saveDailyRows(client: PoolClient, rows: EcbDailyRow[]) {
  if (!rows.length) return;
  try {
    await client.query("BEGIN");
    // Preserve already-recorded historical rates immutably; only fill newly added columns when NULL.
    await client.query(
      `INSERT INTO ecb_reference_rate(rate_date, gbp_per_eur, gbp_per_usd, usd_per_eur, source_url)
       SELECT date::date, "gbpPerEur", "gbpPerUsd", "usdPerEur", "sourceUrl"
       FROM jsonb_to_recordset($1::jsonb)
         AS rate(date text, "gbpPerEur" text, "gbpPerUsd" text, "usdPerEur" text, "sourceUrl" text)
       ON CONFLICT (rate_date) DO UPDATE
         SET gbp_per_usd = coalesce(ecb_reference_rate.gbp_per_usd, EXCLUDED.gbp_per_usd),
             usd_per_eur = coalesce(ecb_reference_rate.usd_per_eur, EXCLUDED.usd_per_eur)`,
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

export function ecbRateStore(database: Pool, fetchRates?: () => Promise<ReportingRate[]>) {
  const loadRemoteRows = fetchRates
    ? async () => dailyRowsFromRates(await fetchRates())
    : () => fetchEcbDailyRows();

  return {
    async loadEcbRates(
      from: string,
      to: string,
      targetCurrency: AppCurrency = "GBP",
    ): Promise<ReportingRate[]> {
      if (!isRateDate(from) || !isRateDate(to) || from > to)
        throw new TypeError("ECB rate range must use valid ordered calendar dates.");
      if (!isAppCurrency(targetCurrency))
        throw new TypeError(`Unsupported target reporting currency: ${String(targetCurrency)}`);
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
            let rows: EcbDailyRow[] | undefined;
            try {
              rows = await loadRemoteRows();
            } catch {
              // A publication outage must not remove previously imported reference evidence.
            }
            if (rows?.length) await saveDailyRows(client, rows);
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
          usd_per_eur: string | null;
          source_url: string;
        }>(
          "SELECT rate_date::text AS date, gbp_per_eur, gbp_per_usd, usd_per_eur, source_url FROM ecb_reference_rate WHERE rate_date BETWEEN $1::date AND $2::date ORDER BY rate_date",
          [from, to],
        );
        const dailyRows: EcbDailyRow[] = result.rows.map((row) => ({
          date: row.date,
          gbpPerEur: row.gbp_per_eur,
          gbpPerUsd: row.gbp_per_usd,
          usdPerEur: row.usd_per_eur,
          sourceUrl: row.source_url,
        }));
        return ecbRatesForTargetCurrency(dailyRows, targetCurrency);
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
    /**
     * Reads already-cached ECB reference rates without triggering remote fetches or locks.
     * Used by offline-safe receipt cross-currency matching.
     */
    async loadCachedFxObservations(from: string, to: string): Promise<FxRateInput[]> {
      if (!isRateDate(from) || !isRateDate(to) || from > to) return [];
      const result = await database.query<{
        date: string;
        gbp_per_eur: string;
        gbp_per_usd: string | null;
        usd_per_eur: string | null;
      }>(
        "SELECT rate_date::text AS date, gbp_per_eur, gbp_per_usd, usd_per_eur FROM ecb_reference_rate WHERE rate_date BETWEEN $1::date AND $2::date ORDER BY rate_date",
        [from, to],
      );
      const observations: FxRateInput[] = [];
      for (const row of result.rows) {
        if (row.gbp_per_eur) {
          observations.push({ date: row.date, from: "EUR", to: "GBP", rate: row.gbp_per_eur });
        }
        if (row.gbp_per_usd) {
          observations.push({ date: row.date, from: "USD", to: "GBP", rate: row.gbp_per_usd });
        }
        if (row.usd_per_eur) {
          observations.push({ date: row.date, from: "EUR", to: "USD", rate: row.usd_per_eur });
        }
      }
      return observations;
    },
  };
}
