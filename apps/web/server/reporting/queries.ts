import type { Currency } from "@ambial/core/money";
import type { PoolClient } from "pg";
import type { ReportPeriod } from "../../lib/reports";
import type { SerializedStatementRow } from "../../lib/statement-import";
import { statementExpenseAmount } from "../imports/expense-amount";
import { isStatementPayment } from "../imports/statement-payment";
import { isIncomingCreditMovement } from "../imports/statement-treatment";
import { syncedBankProvidersFromRegistry } from "../bank-sync/registry";

export const economicExpenses = `WITH expenses AS (
  SELECT e.transaction_id, NULL::text AS personal_expense_id, e.description, e.expense_description,
    e.expense_date AS date, e.category, c.name AS category_name, e.currency,
    coalesce(e.net_minor_units, e.minor_units)::numeric AS minor_units
  FROM current_statement_expense e
  JOIN statement_transaction t ON t.company_id = e.company_id AND t.id = e.transaction_id
  JOIN company_expense_category c ON c.company_id = e.company_id AND c.id = e.category
  WHERE e.company_id = $1 AND e.expense_date BETWEEN $2::date AND $3::date
    AND NOT EXISTS (SELECT 1 FROM active_director_loan_repayment r WHERE r.company_id = e.company_id AND r.transaction_id = e.transaction_id)
    AND NOT EXISTS (SELECT 1 FROM active_director_loan_advance a WHERE a.company_id = e.company_id AND a.transaction_id = e.transaction_id)
    AND NOT EXISTS (SELECT 1 FROM active_invoice_payment_match m WHERE m.company_id = e.company_id AND m.transaction_id = e.transaction_id)
  UNION ALL
  SELECT p.id, p.id, p.supplier, p.purpose, p.expense_date, p.category, c.name, p.currency,
    coalesce(p.net_minor_units, p.minor_units)
  FROM personal_expense p
  JOIN company_expense_category c ON c.company_id = p.company_id AND c.id = p.category
  WHERE p.company_id = $1 AND p.expense_date BETWEEN $2::date AND $3::date
    AND NOT EXISTS (SELECT 1 FROM personal_expense_reversal r WHERE r.company_id = p.company_id AND r.expense_id = p.id)
  UNION ALL
  SELECT s.transaction_id, NULL::text, s.description, s.note, s.treatment_date, s.category, c.name, s.currency, -(s.minor_units::numeric)
  FROM active_statement_treatment s
  JOIN company_expense_category c ON c.company_id = s.company_id AND c.id = s.category
  WHERE s.company_id = $1 AND s.kind = 'expense-refund' AND s.treatment_date BETWEEN $2::date AND $3::date
  UNION ALL
  SELECT sp.transaction_id, NULL::text, ('Stripe fees · ' || sp.payout_id), NULL::text, t.completed_date, 'bank-fees', coalesce(c.name, 'Bank & payment fees'), sp.currency, sp.fees_minor_units::numeric
  FROM active_stripe_payout_match sp
  JOIN statement_transaction t ON t.company_id = sp.company_id AND t.id = sp.transaction_id
  LEFT JOIN company_expense_category c ON c.company_id = sp.company_id AND c.id = 'bank-fees'
  WHERE sp.company_id = $1 AND sp.fees_minor_units > 0 AND t.completed_date BETWEEN $2::date AND $3::date
)`;

export type SalesMonth = { month: string; currency: Currency; minor_units: string };
export type ExpenseMonth = {
  month: string;
  category: string;
  category_name: string;
  currency: Currency;
  minor_units: string;
};
export type ExpenseSource = {
  transaction_id: string;
  personal_expense_id: string | null;
  description: string;
  expense_description: string | null;
  date: string;
  category: string;
  category_name: string;
  currency: Currency;
  minor_units: string;
};
export type InvoiceSource = {
  id: string;
  number: string;
  date: string;
  currency: Currency;
  net_minor_units: string;
};

export function parameters(companyId: string, period: ReportPeriod) {
  return [companyId, period.from, period.to];
}

export async function monthlySales(client: PoolClient, companyId: string, period: ReportPeriod) {
  const result = await client.query<SalesMonth>(
    `WITH income AS (
       SELECT left(i.terms->>'issueDate', 7) AS month, i.currency, i.net_minor_units AS minor_units
       FROM invoice i WHERE i.company_id = $1 AND i.number IS NOT NULL AND i.terms->>'issueDate' BETWEEN $2 AND $3
         AND NOT EXISTS (SELECT 1 FROM invoice_void v WHERE v.company_id = i.company_id AND v.invoice_id = i.id)
       UNION ALL
       SELECT to_char(cn.issue_date, 'YYYY-MM') AS month, cn.currency,
         -(cn.net_minor_units::numeric) AS minor_units
       FROM invoice_credit_note cn
       WHERE cn.company_id = $1 AND cn.issue_date BETWEEN $2::date AND $3::date
       UNION ALL
       SELECT to_char(treatment_date, 'YYYY-MM') AS month, currency,
         minor_units::numeric AS minor_units
       FROM active_statement_treatment
       WHERE company_id = $1 AND kind = 'other-income' AND treatment_date BETWEEN $2::date AND $3::date
       UNION ALL
       SELECT to_char(t.completed_date, 'YYYY-MM') AS month, sp.currency,
         (sp.gross_sales_minor_units - sp.refunds_minor_units)::numeric AS minor_units
       FROM active_stripe_payout_match sp
       JOIN statement_transaction t ON t.company_id = sp.company_id AND t.id = sp.transaction_id
       WHERE sp.company_id = $1 AND t.completed_date BETWEEN $2::date AND $3::date
     )
     SELECT month, currency, sum(minor_units)::text AS minor_units
     FROM income GROUP BY 1, 2 ORDER BY 1, 2`,
    parameters(companyId, period),
  );
  return result.rows;
}

export async function monthlyExpenses(client: PoolClient, companyId: string, period: ReportPeriod) {
  const result = await client.query<ExpenseMonth>(
    `${economicExpenses}
    SELECT to_char(date, 'YYYY-MM') AS month, category, category_name, currency, sum(minor_units)::text AS minor_units
    FROM expenses GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 4`,
    parameters(companyId, period),
  );
  return result.rows;
}

export async function pendingReviewCount(
  client: PoolClient,
  companyId: string,
  period: ReportPeriod,
  syncedProviders: readonly string[] = syncedBankProvidersFromRegistry(),
) {
  const result = await client.query<{ provider: string; evidence: SerializedStatementRow }>(
    `SELECT t.provider, t.evidence FROM statement_transaction t
     WHERE t.company_id = $1 AND t.completed_date BETWEEN $2::date AND $3::date
       AND NOT EXISTS (SELECT 1 FROM current_statement_expense e WHERE e.company_id = t.company_id AND e.transaction_id = t.id)
       AND NOT EXISTS (SELECT 1 FROM active_statement_treatment s WHERE s.company_id = t.company_id AND s.transaction_id = t.id)
       AND NOT EXISTS (SELECT 1 FROM active_stripe_payout_match sp WHERE sp.company_id = t.company_id AND sp.transaction_id = t.id)
       AND NOT EXISTS (SELECT 1 FROM active_director_loan_repayment r WHERE r.company_id = t.company_id AND r.transaction_id = t.id)
       AND NOT EXISTS (SELECT 1 FROM active_director_loan_advance a WHERE a.company_id = t.company_id AND a.transaction_id = t.id)
       AND NOT EXISTS (SELECT 1 FROM active_invoice_payment_match m WHERE m.company_id = t.company_id AND m.transaction_id = t.id)`,
    parameters(companyId, period),
  );
  return result.rows.filter(
    ({ provider, evidence }) =>
      statementExpenseAmount(provider, evidence, syncedProviders) ||
      isStatementPayment(provider, evidence.type, evidence.amount, syncedProviders) ||
      isIncomingCreditMovement(provider, evidence, syncedProviders),
  ).length;
}
