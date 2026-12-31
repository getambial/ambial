import "server-only";

import type { FxRateInput } from "@ambial/core/fx";
import { type Currency, isCurrency } from "@ambial/core/money";
import type { Pool, PoolClient } from "pg";
import {
  ECB_FETCH_TIMEOUT_MS,
  ECB_HISTORY_URL,
  ECB_SOURCE,
  fetchEcbObservations,
  isPositiveDecimal,
  isRateDate,
} from "./ecb";

const REFRESH_INTERVAL = "6 hours";
const INSERT_BATCH_SIZE = 10_000;

// Waiters block on a transaction-scoped lock bounded by lock_timeout; SQLSTATE 55P03 (lock_not_available)
// is swallowed so callers fall back to stale cached rates if the singleflight refresher times out.
async function waitForRefresh(client: PoolClient) {
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('lock_timeout', $1, true)", [
      `${ECB_FETCH_TIMEOUT_MS}ms`,
    ]);
    await client.query(
      "SELECT pg_advisory_xact_lock('fx_reference_rate_refresh'::regclass::oid::bigint)",
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    if (!(error instanceof Error && "code" in error && error.code === "55P03")) throw error;
  }
}

function validateObservations(observations: readonly FxRateInput[]): FxRateInput[] {
  const valid: FxRateInput[] = [];
  for (const obs of observations) {
    if (
      !isRateDate(obs.date) ||
      !isCurrency(obs.from) ||
      !isCurrency(obs.to) ||
      obs.from === obs.to ||
      !isPositiveDecimal(obs.rate)
    ) {
      throw new TypeError("FX reference observation is invalid.");
    }
    const source = obs.source?.trim() || ECB_HISTORY_URL;
    valid.push({
      date: obs.date,
      from: obs.from,
      to: obs.to,
      rate: obs.rate,
      source,
    });
  }
  return valid;
}

async function saveObservations(client: PoolClient, observations: readonly FxRateInput[]) {
  const valid = validateObservations(observations);
  if (!valid.length) return;
  try {
    await client.query("BEGIN");
    // Preserve already-recorded historical observations immutably.
    for (let offset = 0; offset < valid.length; offset += INSERT_BATCH_SIZE) {
      const slice = valid.slice(offset, offset + INSERT_BATCH_SIZE);
      const dates: string[] = [];
      const baseCurrencies: Currency[] = [];
      const quoteCurrencies: Currency[] = [];
      const rates: string[] = [];
      const sourceUrls: string[] = [];
      for (const item of slice) {
        dates.push(item.date);
        baseCurrencies.push(item.from);
        quoteCurrencies.push(item.to);
        rates.push(item.rate);
        sourceUrls.push(item.source ?? ECB_HISTORY_URL);
      }
      await client.query(
        `INSERT INTO fx_reference_rate(source, rate_date, base_currency, quote_currency, rate, source_url)
         SELECT $1, u.rate_date, u.base_currency, u.quote_currency, u.rate, u.source_url
         FROM unnest($2::date[], $3::text[], $4::text[], $5::numeric[], $6::text[])
           AS u(rate_date, base_currency, quote_currency, rate, source_url)
         ON CONFLICT (source, rate_date, base_currency, quote_currency) DO NOTHING`,
        [ECB_SOURCE, dates, baseCurrencies, quoteCurrencies, rates, sourceUrls],
      );
    }
    await client.query(
      `UPDATE fx_reference_rate_refresh
       SET last_success_at = CURRENT_TIMESTAMP,
           latest_date = (SELECT max(rate_date) FROM fx_reference_rate WHERE source = $1)
       WHERE source = $1`,
      [ECB_SOURCE],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

type StoredFxRow = {
  date: string;
  base_currency: Currency;
  quote_currency: Currency;
  rate: string;
  source_url: string;
};

function mapStoredRows(rows: readonly StoredFxRow[]): FxRateInput[] {
  return rows.map((row) => ({
    date: row.date,
    from: row.base_currency,
    to: row.quote_currency,
    rate: row.rate,
    source: row.source_url,
  }));
}

export function ecbRateStore(database: Pool, fetchRates?: () => Promise<FxRateInput[]>) {
  const loadRemote = fetchRates ?? (() => fetchEcbObservations());

  return {
    /**
     * Loads raw ECB `EUR -> <ISO>` reference observations for `[from, to]`,
     * refreshing the shared archive at most once per 6 hours when `to` is newer
     * than the cached latest date.
     */
    async loadEcbRates(from: string, to: string): Promise<FxRateInput[]> {
      if (!isRateDate(from) || !isRateDate(to) || from > to) {
        throw new TypeError("ECB rate range must use valid ordered calendar dates.");
      }
      const client = await database.connect();
      let locked = false;
      try {
        const lock = await client.query<{ locked: boolean }>(
          "SELECT pg_try_advisory_lock('fx_reference_rate_refresh'::regclass::oid::bigint) AS locked",
        );
        locked = lock.rows[0]?.locked ?? false;
        if (locked) {
          await client.query(
            "INSERT INTO fx_reference_rate_refresh(source, source_url) VALUES($1, $2) ON CONFLICT DO NOTHING",
            [ECB_SOURCE, ECB_HISTORY_URL],
          );
          const refresh = await client.query(
            `UPDATE fx_reference_rate_refresh
             SET last_attempt_at = CURRENT_TIMESTAMP
             WHERE source = $1
               AND (latest_date IS NULL OR latest_date < $2::date)
               AND (last_attempt_at IS NULL OR last_attempt_at <= CURRENT_TIMESTAMP - $3::interval)
             RETURNING source`,
            [ECB_SOURCE, to, REFRESH_INTERVAL],
          );
          if (refresh.rowCount) {
            let observations: FxRateInput[] | undefined;
            try {
              observations = await loadRemote();
            } catch {
              // A publication outage must not remove previously imported reference evidence.
            }
            if (observations?.length) await saveObservations(client, observations);
          }
        } else {
          const cached = await client.query<{ sufficient: boolean }>(
            "SELECT latest_date >= $2::date AS sufficient FROM fx_reference_rate_refresh WHERE source = $1",
            [ECB_SOURCE, to],
          );
          if (!cached.rows[0]?.sufficient) await waitForRefresh(client);
        }
        const result = await client.query<StoredFxRow>(
          `SELECT rate_date::text AS date, base_currency, quote_currency, rate::text AS rate, source_url
           FROM fx_reference_rate
           WHERE source = $1 AND rate_date BETWEEN $2::date AND $3::date
           ORDER BY rate_date, base_currency, quote_currency`,
          [ECB_SOURCE, from, to],
        );
        return mapStoredRows(result.rows);
      } finally {
        let destroy = false;
        try {
          if (locked) {
            await client.query(
              "SELECT pg_advisory_unlock('fx_reference_rate_refresh'::regclass::oid::bigint)",
            );
          }
        } catch {
          destroy = true;
        } finally {
          client.release(destroy);
        }
      }
    },

    /**
     * Reads already-cached ECB reference observations without triggering remote fetches or locks.
     * Used by offline-safe receipt cross-currency matching.
     */
    async loadCachedFxObservations(from: string, to: string): Promise<FxRateInput[]> {
      if (!isRateDate(from) || !isRateDate(to) || from > to) return [];
      const result = await database.query<StoredFxRow>(
        `SELECT rate_date::text AS date, base_currency, quote_currency, rate::text AS rate, source_url
         FROM fx_reference_rate
         WHERE source = $1 AND rate_date BETWEEN $2::date AND $3::date
         ORDER BY rate_date, base_currency, quote_currency`,
        [ECB_SOURCE, from, to],
      );
      return mapStoredRows(result.rows);
    },
  };
}
