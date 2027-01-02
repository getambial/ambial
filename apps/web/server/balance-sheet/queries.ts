import type { Invoice } from "@ambial/core/invoices";
import type { Currency } from "@ambial/core/money";
import type { PoolClient } from "pg";
import { type SerializedStatementRow, syncedBankProviders } from "../../lib/statement-import";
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
  wallet_id?: string | null;
  wallet_name?: string | null;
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
  party_id: string;
  supplier: string;
  expense_date: string;
  currency: Currency;
  minor_units: string;
  vat_minor_units: string | null;
};
export type OpeningBalanceRow = {
  id: string;
  wallet_id?: string | null;
  account_kind: "wallet" | "director-loan";
  provider: string | null;
  account: string | null;
  party_id: string | null;
  currency: Currency;
  minor_units: string;
  as_of_date: string;
};

export type SyncedWalletBalanceRow = {
  wallet_id?: string | null;
  provider: string;
  account: string;
  currency: Currency;
  minor_units: string | null;
  observed_date: string | null;
  observed_at: Date | null;
  unresolved_from_date?: string | null;
  latest_unresolved_from_date?: string | null;
  has_unobserved_active_account?: boolean;
};

export async function balanceSheetRecords(
  client: PoolClient,
  companyId: string,
  asOf: string,
  syncedProviders: readonly string[] = syncedBankProviders,
) {
  const bank = await client.query<BankRow>(
    `SELECT t.id, ws.wallet_id, w.name AS wallet_name, t.provider, t.account, t.source_file_hash, t.evidence_hash, t.imported_at, t.evidence,
       CASE WHEN e.transaction_id IS NOT NULL THEN jsonb_build_object('evidence_hash', e.evidence_hash, 'currency', e.currency, 'minor_units', e.minor_units, 'vat_minor_units', e.vat_minor_units) END AS expense,
       CASE WHEN a.transaction_id IS NOT NULL THEN jsonb_build_object('evidence_hash', a.evidence_hash, 'currency', a.currency, 'minor_units', a.minor_units::text, 'payer_id', a.party_id) END AS advance,
       CASE WHEN r.transaction_id IS NOT NULL THEN jsonb_build_object('evidence_hash', r.evidence_hash, 'currency', r.currency, 'minor_units', r.minor_units::text, 'payer_id', r.party_id) END AS repayment,
       CASE WHEN m.transaction_id IS NOT NULL THEN jsonb_build_object('evidence_hash', m.evidence_hash, 'invoice_id', m.invoice_id) END AS payment,
       CASE WHEN s.id IS NOT NULL THEN jsonb_build_object('evidence_hash', s.evidence_hash, 'kind', s.kind, 'currency', s.currency, 'minor_units', s.minor_units) END AS treatment,
       CASE WHEN sp.id IS NOT NULL THEN jsonb_build_object('evidence_hash', sp.evidence_hash, 'currency', sp.currency, 'minor_units', sp.net_minor_units::text) END AS "stripePayout"
     FROM statement_transaction t
     LEFT JOIN wallet_source ws
       ON ws.company_id = t.company_id
      AND ws.provider = t.provider
      AND ws.account_name = t.account
      AND ws.currency = t.currency
     LEFT JOIN wallet w ON w.company_id = ws.company_id AND w.id = ws.wallet_id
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
    `SELECT p.id, p.party_id, p.supplier, p.expense_date::text, p.currency, p.minor_units::text, p.vat_minor_units::text
     FROM personal_expense p WHERE p.company_id = $1 AND p.expense_date <= $2::date
       AND NOT EXISTS (SELECT 1 FROM personal_expense_reversal r WHERE r.company_id = p.company_id AND r.expense_id = p.id)
     ORDER BY p.expense_date, p.id`,
    [companyId, asOf],
  );
  const openingBalances = await client.query<OpeningBalanceRow>(
    `SELECT o.id, ws.wallet_id, o.account_kind, o.provider, coalesce(w.name, o.account) AS account,
            o.party_id, o.currency, o.minor_units::text, o.as_of_date::text
     FROM company_opening_balance o
     LEFT JOIN wallet_source ws
       ON o.account_kind = 'wallet'
      AND ws.company_id = o.company_id
      AND ws.provider = o.provider
      AND ws.account_name = o.account
      AND ws.currency = o.currency
     LEFT JOIN wallet w ON w.company_id = ws.company_id AND w.id = ws.wallet_id
     WHERE o.company_id = $1 AND o.as_of_date <= $2::date
     ORDER BY o.as_of_date, o.id`,
    [companyId, asOf],
  );
  const syncedBalances = await client.query<SyncedWalletBalanceRow>(
    `WITH latest_obs AS (
       SELECT DISTINCT ON (coalesce(ws.wallet_id, 'raw:' || o.provider || ':' || o.account_name || ':' || o.currency))
         coalesce(ws.wallet_id, 'raw:' || o.provider || ':' || o.account_name || ':' || o.currency) AS wallet_key,
         ws.wallet_id,
         o.provider,
         coalesce(w.name, o.account_name) AS account,
         o.currency,
         o.balance_minor_units::text AS minor_units,
         o.observed_date::text AS observed_date,
         o.observed_at
       FROM bank_account_balance_observation o
       LEFT JOIN wallet_source ws
         ON ws.company_id = o.company_id
        AND ws.provider = o.provider
        AND ws.account_name = o.account_name
        AND ws.currency = o.currency
       LEFT JOIN wallet w ON w.company_id = ws.company_id AND w.id = ws.wallet_id
       WHERE o.company_id = $1
         AND o.provider = ANY($3::text[])
         AND o.observed_date <= $2::date
       ORDER BY coalesce(ws.wallet_id, 'raw:' || o.provider || ':' || o.account_name || ':' || o.currency),
                o.observed_date DESC, o.observed_at DESC
     ),
     active_accounts AS (
       SELECT DISTINCT ON (coalesce(ws.wallet_id, 'raw:' || c.connector_id || ':' || a.account_name || ':' || a.currency))
         coalesce(ws.wallet_id, 'raw:' || c.connector_id || ':' || a.account_name || ':' || a.currency) AS wallet_key,
         ws.wallet_id,
         c.connector_id AS provider,
         coalesce(w.name, a.account_name) AS account,
         a.currency
       FROM bank_connection_account a
       JOIN bank_connection c ON c.company_id = a.company_id AND c.id = a.connection_id
       LEFT JOIN wallet_source ws
         ON ws.company_id = a.company_id
        AND ws.provider = c.connector_id
        AND ws.account_name = a.account_name
        AND ws.currency = a.currency
       LEFT JOIN wallet w ON w.company_id = ws.company_id AND w.id = ws.wallet_id
       WHERE a.company_id = $1
         AND c.connector_id = ANY($3::text[])
         AND (
           c.status <> 'disconnected'
           OR (c.disconnected_at IS NOT NULL AND (c.disconnected_at AT TIME ZONE 'UTC')::date > $2::date)
         )
         AND EXISTS (
           SELECT 1 FROM bank_connection_account_period p
           WHERE p.company_id = a.company_id
             AND p.account_id = a.id
             AND (p.active_from AT TIME ZONE 'UTC')::date <= $2::date
             AND (p.active_until IS NULL OR (p.active_until AT TIME ZONE 'UTC')::date > $2::date)
         )
       ORDER BY coalesce(ws.wallet_id, 'raw:' || c.connector_id || ':' || a.account_name || ':' || a.currency),
                a.created_at DESC, a.id DESC
     ),
     -- Per-source observation coverage as of the reporting date: an older observed feed linked to
     -- the same durable wallet must never conceal a replacement feed that was active on $2 without
     -- an observation by $2, even if that replacement feed is later disconnected, removed, or rediscovered.
     unobserved_active_accounts AS (
       SELECT DISTINCT
         coalesce(ws.wallet_id, 'raw:' || c.connector_id || ':' || a.account_name || ':' || a.currency) AS wallet_key,
         a.currency
       FROM bank_connection_account a
       JOIN bank_connection c ON c.company_id = a.company_id AND c.id = a.connection_id
       LEFT JOIN wallet_source ws
         ON ws.company_id = a.company_id
        AND ws.provider = c.connector_id
        AND ws.account_name = a.account_name
        AND ws.currency = a.currency
       WHERE a.company_id = $1
         AND c.connector_id = ANY($3::text[])
         AND (
           c.status <> 'disconnected'
           OR (c.disconnected_at IS NOT NULL AND (c.disconnected_at AT TIME ZONE 'UTC')::date > $2::date)
         )
         AND EXISTS (
           SELECT 1 FROM bank_connection_account_period p
           WHERE p.company_id = a.company_id
             AND p.account_id = a.id
             AND (p.active_from AT TIME ZONE 'UTC')::date <= $2::date
             AND (p.active_until IS NULL OR (p.active_until AT TIME ZONE 'UTC')::date > $2::date)
         )
         AND NOT EXISTS (
           SELECT 1 FROM bank_account_balance_observation o
           WHERE o.company_id = a.company_id
             AND o.account_id = a.id
             AND o.observed_date <= $2::date
         )
     ),
     -- Unresolved history boundaries persist across disconnection/removal so disconnecting a feed
     -- can never conceal known skipped or incomplete transactions on the Balance Sheet.
     -- Preserve both earliest and latest boundaries so an earlier unresolved source cannot hide a
     -- later boundary after the selected balance observation date.
     unresolved_accounts AS (
       SELECT coalesce(ws.wallet_id, 'raw:' || c.connector_id || ':' || a.account_name || ':' || a.currency) AS wallet_key,
              max(ws.wallet_id) AS wallet_id,
              (array_agg(c.connector_id ORDER BY a.unresolved_from_date ASC, a.id ASC))[1] AS provider,
              coalesce(max(w.name), (array_agg(a.account_name ORDER BY a.unresolved_from_date ASC, a.id ASC))[1]) AS account,
              a.currency,
              min(a.unresolved_from_date)::text AS unresolved_from_date,
              max(a.unresolved_from_date)::text AS latest_unresolved_from_date
       FROM bank_connection_account a
       JOIN bank_connection c ON c.company_id = a.company_id AND c.id = a.connection_id
       LEFT JOIN wallet_source ws
         ON ws.company_id = a.company_id
        AND ws.provider = c.connector_id
        AND ws.account_name = a.account_name
        AND ws.currency = a.currency
       LEFT JOIN wallet w ON w.company_id = ws.company_id AND w.id = ws.wallet_id
       WHERE a.company_id = $1
         AND c.connector_id = ANY($3::text[])
         AND a.unresolved_from_date IS NOT NULL
         AND a.unresolved_from_date <= $2::date
       GROUP BY coalesce(ws.wallet_id, 'raw:' || c.connector_id || ':' || a.account_name || ':' || a.currency),
                a.currency
     ),
     wallets AS (
       SELECT coalesce(o.wallet_key, a.wallet_key) AS wallet_key,
              coalesce(o.wallet_id, a.wallet_id) AS wallet_id,
              coalesce(o.provider, a.provider) AS provider,
              coalesce(o.account, a.account) AS account,
              coalesce(o.currency, a.currency) AS currency,
              o.minor_units,
              o.observed_date,
              o.observed_at
       FROM latest_obs o
       FULL OUTER JOIN active_accounts a
         ON a.wallet_key = o.wallet_key AND a.currency = o.currency
     )
     SELECT coalesce(w.wallet_id, u.wallet_id) AS wallet_id,
            coalesce(w.provider, u.provider) AS provider,
            coalesce(w.account, u.account) AS account,
            coalesce(w.currency, u.currency) AS currency,
            w.minor_units,
            w.observed_date,
            w.observed_at,
            u.unresolved_from_date,
            u.latest_unresolved_from_date,
            (uaa.wallet_key IS NOT NULL) AS has_unobserved_active_account
     FROM wallets w
     FULL OUTER JOIN unresolved_accounts u
       ON u.wallet_key = w.wallet_key AND u.currency = w.currency
     LEFT JOIN unobserved_active_accounts uaa
       ON uaa.wallet_key = coalesce(w.wallet_key, u.wallet_key)
      AND uaa.currency = coalesce(w.currency, u.currency)
     ORDER BY coalesce(w.account, u.account), coalesce(w.currency, u.currency), coalesce(w.provider, u.provider)`,
    [companyId, asOf, syncedProviders],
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
