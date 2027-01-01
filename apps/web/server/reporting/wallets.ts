import type { Currency } from "@ambial/core/money";
import type { PoolClient } from "pg";
import type { ReportOverview, ReportPeriod } from "../../lib/reports";
import { parameters } from "./queries";

type WalletDay = {
  wallet_key: string;
  provider: string;
  account: string;
  currency: Currency;
  date: string;
  balance: string;
  valid: boolean;
};

export async function walletObservations(
  client: PoolClient,
  companyId: string,
  period: ReportPeriod,
) {
  const result = await client.query<WalletDay>(
    `WITH annotated AS (
       SELECT t.*,
         coalesce(ws.wallet_id, 'raw:' || t.provider || ':' || t.account || ':' || t.currency) AS wallet_key,
         coalesce(w.name, t.account) AS wallet_name
       FROM statement_transaction t
       LEFT JOIN wallet_source ws
         ON ws.company_id = t.company_id
        AND ws.provider = t.provider
        AND ws.account_name = t.account
        AND ws.currency = t.currency
       LEFT JOIN wallet w ON w.company_id = ws.company_id AND w.id = ws.wallet_id
       WHERE t.company_id = $1
         AND NOT coalesce((t.evidence->>'balanceMissing')::boolean, false)
     ),
     period_rows AS (
       SELECT * FROM annotated
       WHERE completed_date BETWEEN $2::date AND $3::date
     ),
     wallets AS (SELECT DISTINCT wallet_key, currency FROM period_rows),
     prior_dates AS (
       SELECT w.wallet_key, w.currency, (
         SELECT max(a.completed_date) FROM annotated a
         WHERE a.wallet_key = w.wallet_key AND a.currency = w.currency AND a.completed_date < $2::date
       ) AS date
       FROM wallets w
     ),
     history AS (
       SELECT * FROM period_rows
       UNION ALL
       SELECT a.* FROM annotated a JOIN prior_dates p
         ON a.wallet_key = p.wallet_key AND a.currency = p.currency AND a.completed_date = p.date
     ),
     movements AS (
       SELECT *, (evidence->'amount'->>'minorUnits')::numeric AS movement,
         (evidence->'balance'->>'minorUnits')::numeric AS balance FROM history
     ),
     ordered AS (
       -- row_number is stored newest-first (Revolut convention), so DESC walks oldest-to-newest within a day.
       SELECT *, lag(balance) OVER (PARTITION BY wallet_key, currency ORDER BY completed_date, row_number DESC, id) AS previous
       FROM movements
     ),
     daily AS (
       SELECT wallet_key,
         (array_agg(provider ORDER BY row_number, id))[1] AS provider,
         max(wallet_name) AS account,
         currency,
         completed_date AS date,
         (array_agg(balance ORDER BY row_number, id))[1]::text AS balance,
         count(DISTINCT source_file_hash) = 1 AS ordered,
         bool_and(previous IS NULL OR previous + movement = balance) AS continuous
       FROM ordered GROUP BY wallet_key, currency, completed_date
     ),
     checked AS (
       SELECT *, ordered AND continuous AND coalesce(lag(ordered) OVER (PARTITION BY wallet_key, currency ORDER BY date), true) AS valid
       FROM daily
     )
     SELECT wallet_key, provider, account, currency, date::text, balance, valid FROM checked
     WHERE date BETWEEN $2::date AND $3::date ORDER BY account, currency, wallet_key, date`,
    parameters(companyId, period),
  );
  return result.rows;
}

function nextDate(value: string, monthly: boolean) {
  const date = new Date(`${value}T00:00:00Z`);
  if (monthly) date.setUTCMonth(date.getUTCMonth() + 1, 1);
  else date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

export function walletSeries(rows: WalletDay[], period: ReportPeriod): ReportOverview["wallets"] {
  const grouped = new Map<string, WalletDay[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.wallet_key, row.currency]);
    const wallet = grouped.get(key) ?? [];
    wallet.push(row);
    grouped.set(key, wallet);
  }
  const monthly = period.from.slice(0, 7) !== period.to.slice(0, 7);
  return [...grouped.values()].map((observations) => {
    const first = observations[0];
    const last = observations.at(-1);
    if (!first || !last) throw new Error("Wallet observations unavailable.");
    const buckets = new Map<string, WalletDay[]>();
    for (const observation of observations) {
      const key = monthly ? observation.date.slice(0, 7) : observation.date;
      const bucket = buckets.get(key) ?? [];
      bucket.push(observation);
      buckets.set(key, bucket);
    }
    const start = monthly ? `${first.date.slice(0, 7)}-01` : period.from;
    const end = monthly ? `${last.date.slice(0, 7)}-01` : period.to;
    const points: ReportOverview["wallets"][number]["points"] = [];
    for (let date = start; date <= end; date = nextDate(date, monthly)) {
      const bucket = buckets.get(monthly ? date.slice(0, 7) : date);
      const latest = bucket?.at(-1);
      const valid = latest && bucket?.every((observation) => observation.valid);
      const monthEnd = new Date(`${date}T00:00:00Z`);
      if (monthly) monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1, 0);
      let pointDate = monthly ? monthEnd.toISOString().slice(0, 10) : date;
      if (pointDate > period.to) pointDate = period.to;
      points.push({
        date: pointDate,
        balance: valid ? { currency: first.currency, minorUnits: latest.balance } : null,
        observedDate: valid ? latest.date : null,
      });
      if (date === end) break;
    }
    return { walletId: first.wallet_key, account: first.account, currency: first.currency, points };
  });
}
