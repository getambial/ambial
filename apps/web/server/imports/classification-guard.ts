import "server-only";

import type { PoolClient } from "pg";

export type ClassificationTable =
  | "expense"
  | "treatment"
  | "stripe-payout"
  | "invoice-payment"
  | "director-loan"
  | "loan-repayment";

const queries: Record<ClassificationTable, string> = {
  expense:
    "SELECT 'expense'::text AS kind, transaction_id FROM current_statement_expense WHERE company_id = $1 AND transaction_id = ANY($2::text[])",
  treatment:
    "SELECT 'treatment'::text AS kind, transaction_id FROM active_statement_treatment WHERE company_id = $1 AND transaction_id = ANY($2::text[])",
  "stripe-payout":
    "SELECT 'stripe-payout'::text AS kind, transaction_id FROM active_stripe_payout_match WHERE company_id = $1 AND transaction_id = ANY($2::text[])",
  "invoice-payment":
    "SELECT 'invoice-payment'::text AS kind, transaction_id FROM active_invoice_payment_match WHERE company_id = $1 AND transaction_id = ANY($2::text[])",
  "director-loan":
    "SELECT 'director-loan'::text AS kind, transaction_id FROM active_director_loan_advance WHERE company_id = $1 AND transaction_id = ANY($2::text[])",
  "loan-repayment":
    "SELECT 'loan-repayment'::text AS kind, transaction_id FROM active_director_loan_repayment WHERE company_id = $1 AND transaction_id = ANY($2::text[])",
};

const allTables = Object.keys(queries) as ClassificationTable[];

/**
 * Single source of truth for mutual exclusion across all six bank transaction classification tables.
 * Pass `exclude` when the caller handles its own idempotent retry check separately.
 */
export async function findActiveClassification(
  client: PoolClient,
  companyId: string,
  transactionIds: readonly string[],
  exclude: readonly ClassificationTable[] = [],
): Promise<{ kind: ClassificationTable; transactionId: string } | null> {
  if (!transactionIds.length) return null;
  const skipped = new Set(exclude);
  const sql = allTables
    .filter((table) => !skipped.has(table))
    .map((table) => queries[table])
    .join(" UNION ALL ");
  if (!sql) return null;
  const result = await client.query<{ kind: ClassificationTable; transaction_id: string }>(
    `${sql} LIMIT 1`,
    [companyId, [...transactionIds]],
  );
  const row = result.rows[0];
  return row ? { kind: row.kind, transactionId: row.transaction_id } : null;
}
