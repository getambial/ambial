import type { Currency } from "@ambial/core/money";
import type { PoolClient } from "pg";
import type { DirectorLoanEntry } from "../../lib/loan-repayments";

export async function readLoanReport(
  client: PoolClient,
  companyId: string,
  asOf: string,
  includeEntries: boolean,
) {
  const result = await client.query<{
    currency: Currency;
    lent: string;
    repaid: string;
    paid_personally: string;
    owed: string;
    overpaid: string;
    entries?: DirectorLoanEntry[];
  }>(
    `WITH movements AS (
             SELECT a.party_id, a.currency, a.minor_units AS lent, 0::numeric AS paid_personally, 0::numeric AS repaid,
               a.transaction_id AS id, t.completed_date AS date, t.evidence->>'description' AS label,
               'advance' AS kind FROM active_director_loan_advance a
             JOIN statement_transaction t ON t.company_id = a.company_id AND t.id = a.transaction_id
             WHERE a.company_id = $1 AND t.completed_date <= $2::date
             UNION ALL
             SELECT p.party_id, p.currency, 0::numeric, p.minor_units, 0::numeric, p.id, p.expense_date, p.supplier,
               'personal-expense' FROM personal_expense p
             WHERE p.company_id = $1 AND p.expense_date <= $2::date
               AND NOT EXISTS (SELECT 1 FROM personal_expense_reversal r WHERE r.company_id = p.company_id AND r.expense_id = p.id)
             UNION ALL
             SELECT r.party_id, r.currency, 0::numeric, 0::numeric, r.minor_units, r.transaction_id, t.completed_date, t.evidence->>'description',
               'repayment' FROM active_director_loan_repayment r
             JOIN statement_transaction t ON t.company_id = r.company_id AND t.id = r.transaction_id
             WHERE r.company_id = $1 AND t.completed_date <= $2::date
             UNION ALL
             SELECT o.party_id, o.currency,
               CASE WHEN o.minor_units > 0 THEN o.minor_units::numeric ELSE 0::numeric END,
               0::numeric,
               CASE WHEN o.minor_units < 0 THEN (-o.minor_units)::numeric ELSE 0::numeric END,
               o.id, o.as_of_date, 'Opening balance', 'opening-balance'
             FROM company_opening_balance o
             WHERE o.company_id = $1 AND o.account_kind = 'director-loan' AND o.as_of_date <= $2::date AND o.minor_units <> 0
           ), party_totals AS (
             SELECT party_id, currency, sum(lent) AS lent, sum(paid_personally) AS paid_personally,
               sum(repaid) AS repaid, sum(lent + paid_personally - repaid) AS balance
             FROM movements GROUP BY party_id, currency
           )
           SELECT currency, sum(lent)::text AS lent, sum(paid_personally)::text AS paid_personally,
             sum(repaid)::text AS repaid, sum(greatest(balance, 0))::text AS owed,
             sum(greatest(-balance, 0))::text AS overpaid
           ${
             includeEntries
               ? `, (SELECT jsonb_agg(jsonb_build_object(
                  'id', m.id,
                  'date', m.date::text,
                  'label', m.label,
                  'kind', m.kind,
                  'partyId', m.party_id,
                  'partyName', cp.display_name,
                  'amount', jsonb_build_object('currency', m.currency, 'minorUnits', (m.lent + m.paid_personally - m.repaid)::text)
                ) ORDER BY m.date DESC, m.id)
              FROM movements m
              LEFT JOIN company_party cp ON cp.company_id = $1 AND cp.id = m.party_id
              WHERE m.currency = party_totals.currency) AS entries`
               : ""
           }
           FROM party_totals GROUP BY currency ORDER BY currency`,
    [companyId, asOf],
  );
  const totals = result.rows.map(({ currency, lent, paid_personally, repaid, owed, overpaid }) => ({
    ...(BigInt(paid_personally) > 0n
      ? { paidPersonally: { currency, minorUnits: paid_personally } }
      : {}),
    lent: { currency, minorUnits: lent },
    repaid: { currency, minorUnits: repaid },
    owed: { currency, minorUnits: owed },
    ...(BigInt(overpaid) > 0n ? { overpaid: { currency, minorUnits: overpaid } } : {}),
  }));

  return { totals, entries: result.rows.flatMap((row) => row.entries ?? []) };
}
