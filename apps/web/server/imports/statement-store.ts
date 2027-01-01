import { t } from "@/i18n/server";
import type { CompanyRole } from "../../lib/company-capabilities";
import "server-only";

import { createHash, randomUUID } from "node:crypto";
import { pairExchangeLegs } from "@ambial/core/exchanges";
import { type Currency, type SerializedMoney, serializeMoney } from "@ambial/core/money";
import type { Pool, PoolClient } from "pg";
import { formatDate } from "../../lib/format";
import { applyAutoApproveBankRules } from "../bank-rules/store";
import { syncedBankProvidersFromRegistry } from "../bank-sync/registry";
import type { BankConnectorRegistryMap } from "../bank-sync/types";
import { companyReadOnly, companyWrite } from "../company-transaction";
import { readCompanyLockDate } from "../period-locks/store";
import { ensureWalletSource } from "../wallets/store";
import type {
  CsvColumnMapping,
  CsvDelimiter,
  CsvHeaderInspection,
  ExpenseCategoryChange,
  ImportedStatementRow,
  ImportedWallet,
  ImportResult,
  PreviewStatementRow,
  RecentStatementImport,
  SerializedStatementRow,
  StatementPreview,
  StatementProvider,
} from "../../lib/statement-import";
import { MAX_STATEMENT_BYTES } from "../../lib/statement-import";
import type { StatementReportRow } from "../../lib/statement-report";
import type { MatchedStripePayout } from "../../lib/stripe-payouts";
import type { BankReversalEntry, BankTreatment } from "../../lib/treatments";
import { isStatementLoanRepayment } from "./statement-loan-repayment";
import { isStatementPayment } from "./statement-payment";
import { eligibleBankTreatments } from "./statement-treatment";
import { statementExpenseAmount } from "./expense-amount";
import { inspectBankCsv, readGenericBankCsv } from "./csv/read-statement";
import { revolutExchangeLeg } from "./revolut/exchange-leg";
import { readRevolutStatement } from "./revolut/read-statement";
import type { StatementRow } from "./statement-row";

import { StoreError } from "@/server/store-error";

export class StatementImportError extends StoreError {}

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
function calendarDate(value: string) {
  const date = new Date(`${value}T00:00:00Z`);
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    value >= "0001-01-01" &&
    Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 10) === value
  );
}
function identity(row: SerializedStatementRow) {
  return JSON.stringify([row.account, row.amount.currency, row.transactionId]);
}
function evidenceHash(row: SerializedStatementRow) {
  const { rowNumber: _, ...evidence } = row;
  return hash(JSON.stringify(evidence));
}
function serializeRows(rows: StatementRow[]): SerializedStatementRow[] {
  return rows.map((row) => ({
    ...row,
    amount: serializeMoney(row.amount),
    paymentAmount: serializeMoney(row.paymentAmount),
    originalAmount: serializeMoney(row.originalAmount),
    fee: serializeMoney(row.fee),
    balance: serializeMoney(row.balance),
  }));
}
function checkInputSize(input: string) {
  if (typeof input !== "string" || Buffer.byteLength(input, "utf8") > MAX_STATEMENT_BYTES) {
    throw new StatementImportError("validation", t("server.statementTooLarge"));
  }
}
function read(input: string): SerializedStatementRow[] {
  checkInputSize(input);
  try {
    const rows = readRevolutStatement(input);
    if (!rows.length) throw new Error(t("server.statementEmpty"));
    return serializeRows(rows);
  } catch (error) {
    throw new StatementImportError(
      "validation",
      error instanceof Error ? error.message : t("server.statementInvalid"),
    );
  }
}
function readGeneric(input: string, mapping: CsvColumnMapping): SerializedStatementRow[] {
  checkInputSize(input);
  try {
    const rows = readGenericBankCsv(input, mapping);
    if (!rows.length) throw new Error(t("server.statementEmpty"));
    return serializeRows(rows);
  } catch (error) {
    throw new StatementImportError(
      "validation",
      error instanceof Error ? error.message : t("server.statementInvalid"),
    );
  }
}
function genericFileHash(input: string, mapping: CsvColumnMapping) {
  return hash(JSON.stringify({ input, mapping }));
}

type StoredRow = {
  id: string;
  wallet_id: string | null;
  wallet_name: string | null;
  evidence: SerializedStatementRow;
  imported_at: Date;
  evidence_hash: string;
  provider: string;
  expense_category: string | null;
  expense_category_name: string | null;
  expense_description: string | null;
  expense_approval_generation: number | null;
  bank_rule_id: string | null;
  bank_rule_name: string | null;
  auto_approved: boolean | null;
  category_revision: number | null;
  category_history: ExpenseCategoryChange[] | null;
  director_loan: boolean;
  director_loan_id: string | null;
  director_loan_repayment: boolean;
  director_loan_repayment_id: string | null;
  matched_invoice: { id: string; number: string; matchId: string } | null;
  matched_stripe_payout: MatchedStripePayout | null;
  treatment: BankTreatment | null;
  reversal_history: BankReversalEntry[] | null;
};

export async function queryTransactions(
  client: PoolClient,
  companyId: string,
  period?: { from: string; to: string },
  syncedProviders: readonly string[] = syncedBankProvidersFromRegistry(),
): Promise<ImportedStatementRow[]> {
  const params = period ? [companyId, period.from, period.to] : [companyId];
  const dateFilter = period ? " AND t.completed_date BETWEEN $2::date AND $3::date" : "";
  const rows = await client.query<StoredRow>(
    `WITH category_histories AS (
       SELECT h.transaction_id,
              jsonb_agg(jsonb_build_object(
                'revision', h.revision, 'fromCategoryName', h.from_category_name,
                'toCategoryName', h.to_category_name, 'changedAt', h.changed_at,
                'changedByName', u.name
              ) ORDER BY h.revision DESC) AS history
       FROM statement_expense_category_change h
       JOIN "user" u ON u.id = h.changed_by
       WHERE h.company_id = $1
       GROUP BY h.transaction_id
     ),
     reversal_histories AS (
       SELECT transaction_id, jsonb_agg(rev ORDER BY rev->>'reversedAt' DESC) AS history
       FROM (
         SELECT er.transaction_id, jsonb_build_object(
           'id', er.id, 'kind', 'expense', 'reason', er.reason,
           'reversedAt', er.reversed_at, 'reversedByName', u.name
         ) AS rev
         FROM statement_expense_reversal er
         JOIN "user" u ON u.id = er.reversed_by
         WHERE er.company_id = $1
         UNION ALL
         SELECT tr.transaction_id, jsonb_build_object(
           'id', tr.id, 'kind', tr.kind, 'reason', tr.reason,
           'reversedAt', tr.reversed_at, 'reversedByName', u.name
         ) AS rev
         FROM statement_treatment_reversal tr
         JOIN "user" u ON u.id = tr.reversed_by
         WHERE tr.company_id = $1
         UNION ALL
         SELECT sr.transaction_id, jsonb_build_object(
           'id', sr.id, 'kind', 'stripe-payout', 'reason', sr.reason,
           'reversedAt', sr.reversed_at, 'reversedByName', u.name
         ) AS rev
         FROM stripe_payout_match_reversal sr
         JOIN "user" u ON u.id = sr.reversed_by
         WHERE sr.company_id = $1
         UNION ALL
         SELECT mr.transaction_id, jsonb_build_object(
           'id', mr.id, 'kind', 'invoice-payment', 'reason', mr.reason,
           'reversedAt', mr.reversed_at, 'reversedByName', u.name
         ) AS rev
         FROM invoice_payment_match_reversal mr
         JOIN "user" u ON u.id = mr.reversed_by
         WHERE mr.company_id = $1
         UNION ALL
         SELECT ar.transaction_id, jsonb_build_object(
           'id', ar.id, 'kind', 'director-loan', 'reason', ar.reason,
           'reversedAt', ar.reversed_at, 'reversedByName', u.name
         ) AS rev
         FROM director_loan_advance_reversal ar
         JOIN "user" u ON u.id = ar.reversed_by
         WHERE ar.company_id = $1
         UNION ALL
         SELECT rr.transaction_id, jsonb_build_object(
           'id', rr.id, 'kind', 'loan-repayment', 'reason', rr.reason,
           'reversedAt', rr.reversed_at, 'reversedByName', u.name
         ) AS rev
         FROM director_loan_repayment_reversal rr
         JOIN "user" u ON u.id = rr.reversed_by
         WHERE rr.company_id = $1
       ) combined
       GROUP BY transaction_id
     )
     SELECT t.id, ws.wallet_id, w.name AS wallet_name, t.evidence, t.imported_at, t.evidence_hash, t.provider, e.category AS expense_category,
            c.name AS expense_category_name, e.expense_description, e.approval_generation AS expense_approval_generation,
            e.bank_rule_id, e.bank_rule_name,
            e.auto_approved, e.category_revision,
            CASE WHEN e.category_revision > 0 THEN ch.history END AS category_history,
            loan.transaction_id IS NOT NULL AS director_loan,
            loan.id AS director_loan_id,
            repayment.transaction_id IS NOT NULL AS director_loan_repayment,
            repayment.id AS director_loan_repayment_id,
            CASE WHEN i.id IS NOT NULL THEN jsonb_build_object('id', i.id, 'number', i.number, 'matchId', m.id) END AS matched_invoice,
            CASE WHEN sp.id IS NOT NULL THEN jsonb_build_object(
              'matchId', sp.id, 'batchId', sp.batch_id, 'payoutId', sp.payout_id,
              'payoutDate', sp.payout_date::text, 'transactionCount', sp.transaction_count,
              'grossSales', jsonb_build_object('currency', sp.currency, 'minorUnits', sp.gross_sales_minor_units::text),
              'refunds', jsonb_build_object('currency', sp.currency, 'minorUnits', sp.refunds_minor_units::text),
              'fees', jsonb_build_object('currency', sp.currency, 'minorUnits', sp.fees_minor_units::text),
              'net', jsonb_build_object('currency', sp.currency, 'minorUnits', sp.net_minor_units::text)
            ) END AS matched_stripe_payout,
            CASE WHEN st.id IS NOT NULL THEN jsonb_build_object(
              'id', st.id, 'kind', st.kind, 'category', st.category,
              'categoryName', stc.name, 'note', st.note,
              'amount', jsonb_build_object('currency', st.currency, 'minorUnits', st.minor_units),
              'approvedAt', st.approved_at
            ) END AS treatment,
            rh.history AS reversal_history
     FROM statement_transaction t
     LEFT JOIN wallet_source ws
       ON ws.company_id = t.company_id
      AND ws.provider = t.provider
      AND ws.account_name = t.account
      AND ws.currency = t.currency
     LEFT JOIN wallet w ON w.company_id = ws.company_id AND w.id = ws.wallet_id
     LEFT JOIN current_statement_expense e ON e.transaction_id = t.id AND e.company_id = t.company_id
     LEFT JOIN company_expense_category c ON c.company_id = e.company_id AND c.id = e.category
     LEFT JOIN category_histories ch ON ch.transaction_id = t.id
     LEFT JOIN reversal_histories rh ON rh.transaction_id = t.id
     LEFT JOIN active_statement_treatment st ON st.company_id = t.company_id AND st.transaction_id = t.id
     LEFT JOIN company_expense_category stc ON stc.company_id = st.company_id AND stc.id = st.category
     LEFT JOIN active_stripe_payout_match sp ON sp.company_id = t.company_id AND sp.transaction_id = t.id
     LEFT JOIN active_director_loan_repayment repayment ON repayment.company_id = t.company_id AND repayment.transaction_id = t.id
     LEFT JOIN active_director_loan_advance loan ON loan.company_id = t.company_id AND loan.transaction_id = t.id
     LEFT JOIN active_invoice_payment_match m ON m.company_id = t.company_id AND m.transaction_id = t.id
     LEFT JOIN invoice i ON i.company_id = m.company_id AND i.id = m.invoice_id
     WHERE t.company_id = $1${dateFilter}
     ORDER BY t.completed_date DESC, t.row_number, t.imported_at DESC, t.id`,
    params,
  );
  const exchanges = rows.rows.flatMap((row) => {
    const leg = row.provider === "revolut" ? revolutExchangeLeg(row.id, row.evidence) : null;
    return leg ? [leg] : [];
  });
  const pairs = pairExchangeLegs(exchanges);
  const exchangeIds = new Set(exchanges.map((leg) => leg.id));
  const rowsById = new Map(rows.rows.map((row) => [row.id, row]));
  return rows.rows.map((row): ImportedStatementRow => {
    const counterpartId = pairs.get(row.id);
    const counterpart = counterpartId ? rowsById.get(counterpartId) : undefined;
    const expense = statementExpenseAmount(row.provider, row.evidence, syncedProviders);
    const hasTreatment = Boolean(row.treatment) || Boolean(row.matched_stripe_payout);
    const unclassified =
      row.expense_category === null &&
      !row.director_loan &&
      !row.director_loan_repayment &&
      !row.matched_invoice &&
      !hasTreatment;
    const eligibleTreatments = unclassified
      ? eligibleBankTreatments(row.provider, row.evidence, syncedProviders)
      : [];
    return {
      ...row.evidence,
      id: row.id,
      ...(row.wallet_id ? { walletId: row.wallet_id } : {}),
      ...(row.wallet_name ? { walletName: row.wallet_name } : {}),
      provider: row.provider as StatementProvider,
      importedAt: row.imported_at.toISOString(),
      evidenceHash: row.evidence_hash,
      matchedInvoice: row.matched_invoice,
      ...(row.matched_stripe_payout ? { matchedStripePayout: row.matched_stripe_payout } : {}),
      treatment: row.treatment,
      ...(eligibleTreatments.length ? { eligibleTreatments } : {}),
      ...(row.reversal_history?.length ? { reversalHistory: row.reversal_history } : {}),
      directorLoan: row.director_loan,
      ...(row.director_loan_id ? { directorLoanId: row.director_loan_id } : {}),
      directorLoanRepayment: row.director_loan_repayment,
      ...(row.director_loan_repayment_id
        ? { directorLoanRepaymentId: row.director_loan_repayment_id }
        : {}),
      repaymentEligible:
        !row.director_loan_repayment &&
        !hasTreatment &&
        row.expense_category === null &&
        isStatementLoanRepayment(row.provider, row.evidence, syncedProviders),
      paymentEligible:
        !row.director_loan &&
        !row.matched_invoice &&
        !hasTreatment &&
        isStatementPayment(row.provider, row.evidence.type, row.evidence.amount, syncedProviders),
      expenseCategory: row.expense_category,
      expenseCategoryName: row.expense_category_name,
      expenseDescription: row.expense_description,
      ...(row.expense_approval_generation !== null
        ? { expenseApprovalGeneration: row.expense_approval_generation }
        : {}),
      ...(row.bank_rule_id ? { bankRuleId: row.bank_rule_id } : {}),
      ...(row.bank_rule_name ? { bankRuleName: row.bank_rule_name } : {}),
      ...(row.auto_approved ? { autoApproved: true } : {}),
      ...(row.category_revision !== null && {
        expenseCategoryRevision: row.category_revision,
        expenseCategoryHistory: row.category_history ?? [],
      }),
      expenseAmount:
        expense && !row.director_loan_repayment && !hasTreatment ? serializeMoney(expense) : null,
      ...(exchangeIds.has(row.id)
        ? {
            exchange: counterpart
              ? {
                  status: "paired",
                  counterpart: {
                    id: counterpart.id,
                    account: counterpart.evidence.account,
                    amount: counterpart.evidence.amount,
                  },
                }
              : { status: "pending", counterpart: null },
          }
        : {}),
      reviewable:
        row.expense_category === null &&
        !row.director_loan_repayment &&
        !hasTreatment &&
        expense !== null,
    };
  });
}

export async function queryStatementReport(
  client: PoolClient,
  companyId: string,
  from: string,
  to: string,
): Promise<StatementReportRow[]> {
  if (!calendarDate(from) || !calendarDate(to) || from > to) {
    throw new StatementImportError("validation", t("server.dateRangeInvalid"));
  }
  const result = await client.query<{
    provider: StatementProvider;
    account: string;
    currency: Currency;
    first_date: string;
    last_date: string;
    row_count: number;
    money_in: string;
    money_out: string;
    opening: string | null;
    closing: string | null;
  }>(
    `WITH period_rows AS (
       SELECT *, (evidence->'amount'->>'minorUnits')::numeric AS movement,
         (evidence->'balance'->>'minorUnits')::numeric AS balance,
         min(completed_date) OVER (PARTITION BY provider, account, currency) AS first_date,
         max(completed_date) OVER (PARTITION BY provider, account, currency) AS last_date
       FROM statement_transaction WHERE company_id = $1 AND completed_date BETWEEN $2::date AND $3::date
     )
     SELECT provider, account, currency, min(completed_date)::text AS first_date, max(completed_date)::text AS last_date,
       count(*)::integer AS row_count,
       coalesce(sum(movement) FILTER (WHERE movement > 0), 0)::text AS money_in,
       coalesce(sum(movement) FILTER (WHERE movement < 0), 0)::text AS money_out,
       CASE WHEN count(DISTINCT source_file_hash) FILTER (WHERE completed_date = first_date) = 1
         AND bool_and(NOT coalesce((evidence->>'balanceMissing')::boolean, false)) FILTER (WHERE completed_date = first_date)
         THEN ((array_agg(balance - movement ORDER BY completed_date, row_number DESC, id))[1])::text
         ELSE NULL END AS opening,
       CASE WHEN count(DISTINCT source_file_hash) FILTER (WHERE completed_date = last_date) = 1
         AND bool_and(NOT coalesce((evidence->>'balanceMissing')::boolean, false)) FILTER (WHERE completed_date = last_date)
         THEN ((array_agg(balance ORDER BY completed_date DESC, row_number, id))[1])::text
         ELSE NULL END AS closing
     FROM period_rows GROUP BY provider, account, currency ORDER BY account, currency, provider`,
    [companyId, from, to],
  );
  return result.rows.map((row) => ({
    provider: row.provider,
    account: row.account,
    currency: row.currency,
    firstDate: row.first_date,
    lastDate: row.last_date,
    rowCount: row.row_count,
    moneyIn: { currency: row.currency, minorUnits: row.money_in },
    moneyOut: { currency: row.currency, minorUnits: row.money_out },
    opening: row.opening === null ? null : { currency: row.currency, minorUnits: row.opening },
    closing: row.closing === null ? null : { currency: row.currency, minorUnits: row.closing },
  }));
}

export function statementStore(database: Pool, registry?: BankConnectorRegistryMap) {
  const syncedProviders = syncedBankProvidersFromRegistry(registry);
  const unavailable = () => new StatementImportError("not-found", t("server.companyUnavailable"));
  const forbidden = () =>
    new StatementImportError("validation", t("server.insufficientPermission"));
  const write = companyWrite(database, unavailable, forbidden);
  const readOnly = companyReadOnly(database, unavailable);

  async function classify(
    client: PoolClient,
    companyId: string,
    provider: StatementProvider,
    rows: SerializedStatementRow[],
  ): Promise<PreviewStatementRow[]> {
    const existing = await client.query<{
      account: string;
      currency: Currency;
      source_id: string;
      evidence_hash: string;
    }>(
      "SELECT account, currency, source_id, evidence_hash FROM statement_transaction WHERE company_id = $1 AND provider = $2 AND source_id = ANY($3::text[])",
      [companyId, provider, rows.map((row) => row.transactionId)],
    );
    const seen = new Map(
      existing.rows.map((row) => [
        JSON.stringify([row.account, row.currency, row.source_id]),
        row.evidence_hash,
      ]),
    );
    return rows.map((row) => {
      const key = identity(row);
      const fingerprint = evidenceHash(row);
      const previous = seen.get(key);
      if (previous && previous !== fingerprint) {
        throw new StatementImportError(
          "conflict",
          t("server.statementDuplicateRowChanged", { rowNumber: row.rowNumber }),
        );
      }
      seen.set(key, fingerprint);
      return { ...row, status: previous ? "duplicate" : "new" };
    });
  }

  async function persistImport(
    client: PoolClient,
    userId: string,
    role: CompanyRole,
    companyId: string,
    provider: StatementProvider,
    parsed: SerializedStatementRow[],
    fileHash: string,
  ): Promise<ImportResult> {
    await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
    const rows = await classify(client, companyId, provider, parsed);
    const newRows = rows.filter((row) => row.status === "new");
    if (newRows.length) {
      const lockDate = await readCompanyLockDate(client, companyId);
      if (lockDate) {
        const lockedRows = newRows
          .filter((row) => row.completedDate <= lockDate)
          .sort((a, b) => a.completedDate.localeCompare(b.completedDate));
        const earliest = lockedRows[0];
        if (earliest) {
          throw new StatementImportError(
            "conflict",
            t("server.periodLockStatementBlocked", {
              date: formatDate(earliest.completedDate),
              lockDate: formatDate(lockDate),
            }),
          );
        }
      }
      const inserts = newRows.map(({ status: _, ...row }) => ({
        id: randomUUID(),
        account: row.account,
        currency: row.amount.currency,
        source_id: row.transactionId,
        completed_date: row.completedDate,
        row_number: row.rowNumber,
        evidence: row,
        evidence_hash: evidenceHash(row),
      }));
      const distinctSources = new Map<string, { accountName: string; currency: Currency }>();
      for (const item of inserts) {
        const key = JSON.stringify([item.account, item.currency]);
        if (!distinctSources.has(key)) {
          distinctSources.set(key, { accountName: item.account, currency: item.currency });
        }
      }
      const incomingByWallet = new Map<
        string,
        Array<{ accountName: string; minDate: string; maxDate: string }>
      >();
      for (const source of distinctSources.values()) {
        const walletId = await ensureWalletSource(client, companyId, {
          provider,
          accountName: source.accountName,
          currency: source.currency,
        });
        const sourceInserts = inserts.filter(
          (item) => item.account === source.accountName && item.currency === source.currency,
        );
        const sourceDates = sourceInserts.map((item) => item.completed_date).sort();
        const incomingMin = sourceDates[0] ?? "";
        const incomingMax = sourceDates.at(-1) ?? "";
        // Compute this source's full projected range (existing + incoming) so incremental imports
        // cannot interleave with a sibling source linked to the same durable wallet.
        const ownRangeRes = await client.query<{
          min_date: string | null;
          max_date: string | null;
        }>(
          `SELECT min(completed_date)::text AS min_date, max(completed_date)::text AS max_date
           FROM statement_transaction
           WHERE company_id = $1 AND provider = $2 AND account = $3 AND currency = $4`,
          [companyId, provider, source.accountName, source.currency],
        );
        const ownMin = ownRangeRes.rows[0]?.min_date;
        const ownMax = ownRangeRes.rows[0]?.max_date;
        const minNewDate = ownMin && ownMin < incomingMin ? ownMin : incomingMin;
        const maxNewDate = ownMax && ownMax > incomingMax ? ownMax : incomingMax;
        const siblingIncoming = incomingByWallet.get(walletId) ?? [];
        for (const prior of siblingIncoming) {
          if (prior.minDate <= maxNewDate && minNewDate <= prior.maxDate) {
            throw new StatementImportError(
              "conflict",
              `This statement creates overlapping date ranges (${minNewDate} to ${maxNewDate}) across accounts linked to the same wallet.`,
            );
          }
        }
        siblingIncoming.push({
          accountName: source.accountName,
          minDate: minNewDate,
          maxDate: maxNewDate,
        });
        incomingByWallet.set(walletId, siblingIncoming);
        const overlapRes = await client.query<{ min_date: string; max_date: string }>(
          `SELECT min(t.completed_date)::text AS min_date, max(t.completed_date)::text AS max_date
           FROM statement_transaction t
           JOIN wallet_source ws
             ON ws.company_id = t.company_id
            AND ws.provider = t.provider
            AND ws.account_name = t.account
            AND ws.currency = t.currency
           WHERE t.company_id = $1
             AND ws.wallet_id = $2
             AND NOT (t.provider = $3 AND t.account = $4 AND t.currency = $5)
           GROUP BY t.provider, t.account, t.currency
           HAVING min(t.completed_date) <= $7::date AND $6::date <= max(t.completed_date)
           LIMIT 1`,
          [
            companyId,
            walletId,
            provider,
            source.accountName,
            source.currency,
            minNewDate,
            maxNewDate,
          ],
        );
        const siblingOverlap = overlapRes.rows[0];
        if (siblingOverlap) {
          throw new StatementImportError(
            "conflict",
            `This statement (${minNewDate} to ${maxNewDate}) overlaps another source linked to this wallet (${siblingOverlap.min_date} to ${siblingOverlap.max_date}).`,
          );
        }
      }
      await client.query(
        `INSERT INTO statement_transaction (id, company_id, provider, account, currency, source_id, completed_date, row_number, evidence, evidence_hash, source_file_hash, imported_by)
         SELECT i.id, $1, $2, i.account, i.currency, i.source_id, i.completed_date, i.row_number, i.evidence, i.evidence_hash, $3, $4
         FROM jsonb_to_recordset($5::jsonb) AS i(id text, account text, currency text, source_id text, completed_date date, row_number integer, evidence jsonb, evidence_hash text)`,
        [companyId, provider, fileHash, userId, JSON.stringify(inserts)],
      );
      const autoApprovedCount = await applyAutoApproveBankRules(client, {
        companyId,
        userId,
        role,
        provider,
        insertedTransactions: inserts,
        syncedProviders,
      });
      return {
        importedCount: newRows.length,
        duplicateCount: rows.length - newRows.length,
        ...(autoApprovedCount > 0 ? { autoApprovedCount } : {}),
      };
    }
    return { importedCount: newRows.length, duplicateCount: rows.length - newRows.length };
  }

  return {
    async inspectCsv(
      userId: string,
      companyId: string,
      input: string,
      delimiter?: CsvDelimiter,
    ): Promise<CsvHeaderInspection> {
      return readOnly(userId, companyId, async () => {
        checkInputSize(input);
        try {
          return inspectBankCsv(input, delimiter);
        } catch (error) {
          throw new StatementImportError(
            "validation",
            error instanceof Error ? error.message : t("server.statementInvalid"),
          );
        }
      });
    },
    async preview(userId: string, companyId: string, input: string): Promise<StatementPreview> {
      return readOnly(userId, companyId, async (client) => {
        const rows = await classify(client, companyId, "revolut", read(input));
        const newCount = rows.filter((row) => row.status === "new").length;
        return { fileHash: hash(input), rows, newCount, duplicateCount: rows.length - newCount };
      });
    },
    async previewGenericCsv(
      userId: string,
      companyId: string,
      input: string,
      mapping: CsvColumnMapping,
    ): Promise<StatementPreview> {
      return readOnly(userId, companyId, async (client) => {
        const rows = await classify(client, companyId, "csv", readGeneric(input, mapping));
        const newCount = rows.filter((row) => row.status === "new").length;
        return {
          fileHash: genericFileHash(input, mapping),
          rows,
          newCount,
          duplicateCount: rows.length - newCount,
        };
      });
    },
    async confirm(
      userId: string,
      companyId: string,
      input: string,
      fileHash: string,
    ): Promise<ImportResult> {
      return write(userId, companyId, "bookkeeping.write", async (client, role) => {
        const parsed = read(input);
        if (hash(input) !== fileHash)
          throw new StatementImportError("conflict", t("server.statementPreviewChanged"));
        return persistImport(client, userId, role, companyId, "revolut", parsed, fileHash);
      });
    },
    async confirmGenericCsv(
      userId: string,
      companyId: string,
      input: string,
      mapping: CsvColumnMapping,
      fileHash: string,
    ): Promise<ImportResult> {
      return write(userId, companyId, "bookkeeping.write", async (client, role) => {
        const parsed = readGeneric(input, mapping);
        if (genericFileHash(input, mapping) !== fileHash)
          throw new StatementImportError("conflict", t("server.statementPreviewChanged"));
        return persistImport(client, userId, role, companyId, "csv", parsed, fileHash);
      });
    },
    async listTransactions(userId: string, companyId: string): Promise<ImportedStatementRow[]> {
      return readOnly(userId, companyId, (client) =>
        queryTransactions(client, companyId, undefined, syncedProviders),
      );
    },
    async listWallets(userId: string, companyId: string): Promise<ImportedWallet[]> {
      return readOnly(userId, companyId, async (client) => {
        const rows = await client.query<{
          wallet_id: string | null;
          provider: StatementProvider;
          account: string;
          currency: Currency;
          row_count: number;
          earliest_date: string | null;
          latest_date: string | null;
          latest_balance: SerializedMoney | null;
          latest_balance_source: "statement" | "api" | null;
          latest_balance_observed_at: Date | null;
          sources: Array<{ provider: StatementProvider; account: string }> | null;
        }>(
          `WITH wallet_rows AS (
             SELECT t.*,
               coalesce(ws.wallet_id, 'raw:' || t.provider || ':' || t.account || ':' || t.currency) AS wallet_key,
               ws.wallet_id,
               w.name AS wallet_name,
               max(t.completed_date) OVER (
                 PARTITION BY coalesce(ws.wallet_id, 'raw:' || t.provider || ':' || t.account || ':' || t.currency)
               ) AS latest_date
             FROM statement_transaction t
             LEFT JOIN wallet_source ws
               ON ws.company_id = t.company_id
              AND ws.provider = t.provider
              AND ws.account_name = t.account
              AND ws.currency = t.currency
             LEFT JOIN wallet w ON w.company_id = ws.company_id AND w.id = ws.wallet_id
             WHERE t.company_id = $1
           ),
           grouped AS (
             SELECT wallet_key,
               max(wallet_id) AS wallet_id,
               (array_agg(provider ORDER BY completed_date DESC, row_number, id))[1] AS provider,
               coalesce(max(wallet_name), (array_agg(account ORDER BY completed_date DESC, row_number, id))[1]) AS account,
               currency,
               count(*)::integer AS row_count,
               min(completed_date)::text AS earliest_date,
               max(completed_date)::text AS latest_date,
               max(imported_at) FILTER (WHERE completed_date = latest_date) AS latest_date_imported_at,
               max(imported_at) FILTER (WHERE coalesce((evidence->>'balanceMissing')::boolean, false)) AS latest_missing_imported_at,
               CASE WHEN count(DISTINCT source_file_hash) FILTER (WHERE completed_date = latest_date) = 1
                 AND bool_and(NOT coalesce((evidence->>'balanceMissing')::boolean, false)) FILTER (WHERE completed_date = latest_date)
                 THEN (array_agg(evidence->'balance' ORDER BY completed_date DESC, row_number, id))[1]
                 ELSE NULL END AS latest_balance
             FROM wallet_rows
             GROUP BY wallet_key, currency
           ),
           synced_obs AS (
             SELECT DISTINCT ON (coalesce(ws.wallet_id, 'raw:' || o.provider || ':' || o.account_name || ':' || o.currency))
               coalesce(ws.wallet_id, 'raw:' || o.provider || ':' || o.account_name || ':' || o.currency) AS wallet_key,
               ws.wallet_id,
               o.provider,
               coalesce(w.name, o.account_name) AS account,
               o.currency,
               jsonb_build_object('currency', o.currency, 'minorUnits', o.balance_minor_units::text) AS latest_balance,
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
               AND o.provider = ANY($2::text[])
             ORDER BY coalesce(ws.wallet_id, 'raw:' || o.provider || ':' || o.account_name || ':' || o.currency),
                      o.observed_date DESC, o.observed_at DESC
           ),
           active_synced_accounts AS (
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
               AND c.connector_id = ANY($2::text[])
               AND c.status <> 'disconnected'
               AND a.removed_at IS NULL
             ORDER BY coalesce(ws.wallet_id, 'raw:' || c.connector_id || ':' || a.account_name || ':' || a.currency),
                      a.created_at DESC, a.id DESC
           ),
           synced_balances AS (
             SELECT coalesce(o.wallet_key, a.wallet_key) AS wallet_key,
                    coalesce(o.wallet_id, a.wallet_id) AS wallet_id,
                    coalesce(o.provider, a.provider) AS provider,
                    coalesce(o.account, a.account) AS account,
                    coalesce(o.currency, a.currency) AS currency,
                    o.latest_balance,
                    o.observed_date,
                    o.observed_at
             FROM synced_obs o
             FULL OUTER JOIN active_synced_accounts a
               ON a.wallet_key = o.wallet_key AND a.currency = o.currency
           ),
           wallet_sources AS (
             SELECT wallet_id,
               jsonb_agg(
                 jsonb_build_object('provider', provider, 'account', account_name)
                 ORDER BY created_at, provider, account_name
               ) AS sources
             FROM wallet_source
             WHERE company_id = $1
             GROUP BY wallet_id
           )
           SELECT coalesce(g.wallet_id, s.wallet_id) AS wallet_id,
                  coalesce(s.provider, g.provider) AS provider,
                  coalesce(g.account, s.account) AS account,
                  coalesce(g.currency, s.currency) AS currency,
                  coalesce(g.row_count, 0) AS row_count,
                  g.earliest_date,
                  g.latest_date,
                  CASE
                    WHEN s.latest_balance IS NOT NULL
                      AND (
                        g.row_count IS NULL
                        OR (
                          s.observed_at >= coalesce(g.latest_missing_imported_at, '-infinity'::timestamptz)
                          AND (
                            s.observed_date > g.latest_date
                            OR (
                              g.latest_balance IS NULL
                              AND s.observed_date = g.latest_date
                              AND s.observed_at >= g.latest_date_imported_at
                            )
                          )
                        )
                      )
                    THEN s.latest_balance
                    WHEN g.latest_balance IS NOT NULL THEN g.latest_balance
                    ELSE NULL
                  END AS latest_balance,
                  CASE
                    WHEN s.latest_balance IS NOT NULL
                      AND (
                        g.row_count IS NULL
                        OR (
                          s.observed_at >= coalesce(g.latest_missing_imported_at, '-infinity'::timestamptz)
                          AND (
                            s.observed_date > g.latest_date
                            OR (
                              g.latest_balance IS NULL
                              AND s.observed_date = g.latest_date
                              AND s.observed_at >= g.latest_date_imported_at
                            )
                          )
                        )
                      )
                    THEN 'api'
                    WHEN g.latest_balance IS NOT NULL THEN 'statement'
                    ELSE NULL
                  END AS latest_balance_source,
                  CASE
                    WHEN s.latest_balance IS NOT NULL
                      AND (
                        g.row_count IS NULL
                        OR (
                          s.observed_at >= coalesce(g.latest_missing_imported_at, '-infinity'::timestamptz)
                          AND (
                            s.observed_date > g.latest_date
                            OR (
                              g.latest_balance IS NULL
                              AND s.observed_date = g.latest_date
                              AND s.observed_at >= g.latest_date_imported_at
                            )
                          )
                        )
                      )
                    THEN s.observed_at
                    ELSE NULL
                  END AS latest_balance_observed_at,
                  ws.sources
           FROM grouped g
           FULL OUTER JOIN synced_balances s
             ON s.wallet_key = g.wallet_key AND s.currency = g.currency
           LEFT JOIN wallet_sources ws
             ON ws.wallet_id = coalesce(g.wallet_id, s.wallet_id)
           ORDER BY coalesce(g.account, s.account), coalesce(g.currency, s.currency), coalesce(s.provider, g.provider)`,
          [companyId, syncedProviders],
        );
        return rows.rows.map((row) => ({
          ...(row.wallet_id ? { walletId: row.wallet_id } : {}),
          provider: row.provider,
          account: row.account,
          currency: row.currency,
          rowCount: row.row_count,
          earliestDate: row.earliest_date,
          latestDate: row.latest_date,
          latestBalance: row.latest_balance,
          ...(row.latest_balance_source === "api"
            ? { latestBalanceSource: row.latest_balance_source }
            : {}),
          ...(row.latest_balance_observed_at
            ? { latestBalanceObservedAt: row.latest_balance_observed_at.toISOString() }
            : {}),
          ...(row.sources && row.sources.length > 0 ? { sources: row.sources } : {}),
        }));
      });
    },
    async listStatementReport(
      userId: string,
      companyId: string,
      from: string,
      to: string,
    ): Promise<StatementReportRow[]> {
      return readOnly(userId, companyId, (client) =>
        queryStatementReport(client, companyId, from, to),
      );
    },
    async listRecentImports(userId: string, companyId: string): Promise<RecentStatementImport[]> {
      return readOnly(userId, companyId, async (client) => {
        const rows = await client.query<{ imported_at: Date; row_count: number }>(
          `SELECT imported_at, count(*)::integer AS row_count FROM statement_transaction
           WHERE company_id = $1 GROUP BY source_file_hash, imported_at
           ORDER BY imported_at DESC, source_file_hash LIMIT 5`,
          [companyId],
        );
        return rows.rows.map((row) => ({
          importedAt: row.imported_at.toISOString(),
          rowCount: row.row_count,
        }));
      });
    },
  };
}
