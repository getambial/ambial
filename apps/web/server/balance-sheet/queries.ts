import type { Invoice } from "@ambial/core/invoices";
import type { Currency } from "@ambial/core/money";
import type { PoolClient } from "pg";
import type { SerializedStatementRow } from "../../lib/statement-import";
import type { BankTreatmentKind } from "../../lib/treatments";

type Treatment = {
  evidence_hash: string;
  currency: Currency;
  minor_units: string;
  vat_minor_units?: string | null;
  payer_id?: string;
};
export type BankRow = {
  id: string;
  provider: string;
  account: string;
  source_file_hash: string;
  evidence_hash: string;
  imported_at?: Date;
  evidence: SerializedStatementRow;
  expense: Treatment | null;
  advance: Treatment | null;
  repayment: Treatment | null;
  payment: { evidence_hash: string; invoice_id: string } | null;
  treatment?: (Treatment & { kind: BankTreatmentKind }) | null;
  stripePayout?: Treatment | null;
};
export type InvoiceRow = {
  id: string;
  number: string;
  currency: Currency;
  gross_minor_units: string;
  tax_minor_units: string;
  terms: Invoice;
  transaction_id: string | null;
};
export type CreditNoteRow = {
  id: string;
  invoice_id: string;
  buyer_id: string | null;
  customer: string;
  number: string;
  issue_date: string;
  currency: Currency;
  gross_minor_units: string;
  tax_minor_units: string;
};
type PersonalRow = {
  id: string;
  paid_by: string;
  supplier: string;
  expense_date: string;
  currency: Currency;
  minor_units: string;
  vat_minor_units: string | null;
};
export type OpeningBalanceRow = {
  id: string;
  account_kind: "wallet" | "director-loan";
  provider: string | null;
  account: string | null;
  payer_user_id: string | null;
  currency: Currency;
  minor_units: string;
  as_of_date: string;
};

export type SyncedWalletBalanceRow = {
  provider: string;
  account: string;
  currency: Currency;
  minor_units: string | null;
  observed_date: string | null;
  observed_at: Date | null;
  unresolved_from_date?: string | null;
};

export async function balanceSheetRecords(client: PoolClient, companyId: string, asOf: string) {
  const bank = await client.query<BankRow>(
    `SELECT t.id, t.provider, t.account, t.source_file_hash, t.evidence_hash, t.imported_at, t.evidence,
       CASE WHEN e.transaction_id IS NOT NULL THEN jsonb_build_object('evidence_hash', e.evidence_hash, 'currency', e.currency, 'minor_units', e.minor_units, 'vat_minor_units', e.vat_minor_units) END AS expense,
       CASE WHEN a.transaction_id IS NOT NULL THEN jsonb_build_object('evidence_hash', a.evidence_hash, 'currency', a.currency, 'minor_units', a.minor_units::text, 'payer_id', a.lender_user_id) END AS advance,
       CASE WHEN r.transaction_id IS NOT NULL THEN jsonb_build_object('evidence_hash', r.evidence_hash, 'currency', r.currency, 'minor_units', r.minor_units::text, 'payer_id', r.lender_user_id) END AS repayment,
       CASE WHEN m.transaction_id IS NOT NULL THEN jsonb_build_object('evidence_hash', m.evidence_hash, 'invoice_id', m.invoice_id) END AS payment,
       CASE WHEN s.id IS NOT NULL THEN jsonb_build_object('evidence_hash', s.evidence_hash, 'kind', s.kind, 'currency', s.currency, 'minor_units', s.minor_units) END AS treatment,
       CASE WHEN sp.id IS NOT NULL THEN jsonb_build_object('evidence_hash', sp.evidence_hash, 'currency', sp.currency, 'minor_units', sp.net_minor_units::text) END AS "stripePayout"
     FROM statement_transaction t
     LEFT JOIN current_statement_expense e ON e.company_id = t.company_id AND e.transaction_id = t.id
     LEFT JOIN active_statement_treatment s ON s.company_id = t.company_id AND s.transaction_id = t.id
     LEFT JOIN active_stripe_payout_match sp ON sp.company_id = t.company_id AND sp.transaction_id = t.id
     LEFT JOIN active_director_loan_advance a ON a.company_id = t.company_id AND a.transaction_id = t.id
     LEFT JOIN active_director_loan_repayment r ON r.company_id = t.company_id AND r.transaction_id = t.id
     LEFT JOIN active_invoice_payment_match m ON m.company_id = t.company_id AND m.transaction_id = t.id
     WHERE t.company_id = $1 AND t.completed_date <= $2::date
     -- row_number is stored newest-first (Revolut convention), so DESC walks oldest-to-newest within a day.
     ORDER BY t.completed_date, t.row_number DESC, t.id`,
    [companyId, asOf],
  );
  const invoices = await client.query<InvoiceRow>(
    `SELECT i.id, i.number, i.currency, i.gross_minor_units::text, i.tax_minor_units::text, i.terms, m.transaction_id FROM invoice i
     LEFT JOIN active_invoice_payment_match m ON m.company_id = i.company_id AND m.invoice_id = i.id
     WHERE i.company_id = $1 AND i.number IS NOT NULL AND i.terms->>'issueDate' <= $2
       AND NOT EXISTS (SELECT 1 FROM invoice_void v WHERE v.company_id = i.company_id AND v.invoice_id = i.id)
     ORDER BY i.terms->>'issueDate', i.id`,
    [companyId, asOf],
  );
  const creditNotes = await client.query<CreditNoteRow>(
    `SELECT cn.id, cn.invoice_id, i.terms->'buyer'->>'id' AS buyer_id, i.terms->>'customer' AS customer, cn.number, cn.issue_date::text,
       cn.currency, cn.gross_minor_units::text, cn.tax_minor_units::text
     FROM invoice_credit_note cn
     JOIN invoice i ON i.company_id = cn.company_id AND i.id = cn.invoice_id
     WHERE cn.company_id = $1 AND cn.issue_date <= $2::date
     ORDER BY cn.issue_date, cn.id`,
    [companyId, asOf],
  );
  const personal = await client.query<PersonalRow>(
    `SELECT p.id, p.paid_by, p.supplier, p.expense_date::text, p.currency, p.minor_units::text, p.vat_minor_units::text
     FROM personal_expense p WHERE p.company_id = $1 AND p.expense_date <= $2::date
       AND NOT EXISTS (SELECT 1 FROM personal_expense_reversal r WHERE r.company_id = p.company_id AND r.expense_id = p.id)
     ORDER BY p.expense_date, p.id`,
    [companyId, asOf],
  );
  const openingBalances = await client.query<OpeningBalanceRow>(
    `SELECT id, account_kind, provider, account, payer_user_id, currency, minor_units::text, as_of_date::text
     FROM company_opening_balance
     WHERE company_id = $1 AND as_of_date <= $2::date
     ORDER BY as_of_date, id`,
    [companyId, asOf],
  );
  const syncedBalances = await client.query<SyncedWalletBalanceRow>(
    `WITH latest_obs AS (
       SELECT DISTINCT ON (provider, account_name, currency)
         provider,
         account_name AS account,
         currency,
         balance_minor_units::text AS minor_units,
         observed_date::text AS observed_date,
         observed_at
       FROM bank_account_balance_observation
       WHERE company_id = $1
         AND provider IN ('starling', 'enable-banking')
         AND observed_date <= $2::date
       ORDER BY provider, account_name, currency, observed_date DESC, observed_at DESC
     ),
     active_accounts AS (
       SELECT DISTINCT c.connector_id AS provider,
              a.account_name AS account,
              a.currency
       FROM bank_connection_account a
       JOIN bank_connection c ON c.company_id = a.company_id AND c.id = a.connection_id
       WHERE a.company_id = $1
         AND c.connector_id IN ('starling', 'enable-banking')
         AND c.status <> 'disconnected'
         AND a.removed_at IS NULL
         AND (a.created_at AT TIME ZONE 'UTC')::date <= $2::date
     ),
     -- Unresolved history boundaries persist across disconnection/removal so disconnecting a feed
     -- can never conceal known skipped or incomplete transactions on the Balance Sheet.
     unresolved_accounts AS (
       SELECT c.connector_id AS provider,
              a.account_name AS account,
              a.currency,
              min(a.unresolved_from_date)::text AS unresolved_from_date
       FROM bank_connection_account a
       JOIN bank_connection c ON c.company_id = a.company_id AND c.id = a.connection_id
       WHERE a.company_id = $1
         AND c.connector_id IN ('starling', 'enable-banking')
         AND a.unresolved_from_date IS NOT NULL
         AND a.unresolved_from_date <= $2::date
       GROUP BY c.connector_id, a.account_name, a.currency
     ),
     wallets AS (
       SELECT coalesce(o.provider, a.provider) AS provider,
              coalesce(o.account, a.account) AS account,
              coalesce(o.currency, a.currency) AS currency,
              o.minor_units,
              o.observed_date,
              o.observed_at
       FROM latest_obs o
       FULL OUTER JOIN active_accounts a
         ON a.provider = o.provider AND a.account = o.account AND a.currency = o.currency
     )
     SELECT coalesce(w.provider, u.provider) AS provider,
            coalesce(w.account, u.account) AS account,
            coalesce(w.currency, u.currency) AS currency,
            w.minor_units,
            w.observed_date,
            w.observed_at,
            u.unresolved_from_date
     FROM wallets w
     FULL OUTER JOIN unresolved_accounts u
       ON u.provider = w.provider AND u.account = w.account AND u.currency = w.currency
     ORDER BY coalesce(w.account, u.account), coalesce(w.currency, u.currency), coalesce(w.provider, u.provider)`,
    [companyId, asOf],
  );
  return {
    bank: bank.rows,
    invoices: invoices.rows,
    creditNotes: creditNotes.rows,
    personal: personal.rows,
    openingBalances: openingBalances.rows,
    syncedBalances: syncedBalances.rows,
  };
}
