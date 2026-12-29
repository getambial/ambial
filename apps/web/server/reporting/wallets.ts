import type { Currency } from "@ambial/core/money";
import type { PoolClient } from "pg";
import type { ReportOverview, ReportPeriod } from "../../lib/reports";
import { parameters } from "./queries";

type WalletDay = {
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
    `WITH period_rows AS (
       SELECT * FROM statement_transaction
       WHERE company_id = $1 AND completed_date BETWEEN $2::date AND $3::date
         AND NOT coalesce((evidence->>'balanceMissing')::boolean, false)
     ), wallets AS (SELECT DISTINCT provider, account, currency FROM period_rows), prior_dates AS (
       SELECT w.*, (SELECT max(t.completed_date) FROM statement_transaction t
         WHERE t.company_id = $1 AND t.provider = w.provider AND t.account = w.account AND t.currency = w.currency AND t.completed_date < $2::date
           AND NOT coalesce((t.evidence->>'balanceMissing')::boolean, false)) AS date
       FROM wallets w
     ), history AS (
       SELECT * FROM period_rows
       UNION ALL SELECT t.* FROM statement_transaction t JOIN prior_dates p
         ON t.provider = p.provider AND t.account = p.account AND t.currency = p.currency AND t.completed_date = p.date
         WHERE t.company_id = $1 AND NOT coalesce((t.evidence->>'balanceMissing')::boolean, false)
     ), movements AS (
       SELECT *, (evidence->'amount'->>'minorUnits')::numeric AS movement,
         (evidence->'balance'->>'minorUnits')::numeric AS balance FROM history
     ), ordered AS (
       -- row_number is stored newest-first (Revolut convention), so DESC walks oldest-to-newest within a day.
       SELECT *, lag(balance) OVER (PARTITION BY provider, account, currency ORDER BY completed_date, row_number DESC, id) AS previous
       FROM movements
     ), daily AS (
       SELECT provider, account, currency, completed_date AS date,
         (array_agg(balance ORDER BY row_number, id))[1]::text AS balance,
         count(DISTINCT source_file_hash) = 1 AS ordered,
         bool_and(previous IS NULL OR previous + movement = balance) AS continuous
       FROM ordered GROUP BY provider, account, currency, completed_date
     ), checked AS (
       SELECT *, ordered AND continuous AND coalesce(lag(ordered) OVER (PARTITION BY provider, account, currency ORDER BY date), true) AS valid
       FROM daily
     ) SELECT provider, account, currency, date::text, balance, valid FROM checked
       WHERE date BETWEEN $2::date AND $3::date ORDER BY account, currency, provider, date`,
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
    const key = JSON.stringify([row.provider, row.account, row.currency]);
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
    return { account: first.account, currency: first.currency, points };
  });
}
