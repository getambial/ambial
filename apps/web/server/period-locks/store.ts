import "server-only";

import { randomUUID } from "node:crypto";
import type { Invoice } from "@ambial/core/invoices";
import type { Pool, PoolClient } from "pg";
import { t } from "@/i18n/server";
import { isValidDateRange } from "../../lib/date-range";
import { formatDate } from "../../lib/format";
import {
  isReopeningLock,
  MAX_LOCK_REASON_LENGTH,
  type PeriodLockEvent,
  type PeriodLockReadiness,
  type PeriodLockSummary,
  type UpdateLockDateInput,
} from "../../lib/period-locks";
import type { SerializedStatementRow } from "../../lib/statement-import";
import { companyReadOnly, companyWrite } from "../company-transaction";
import { syncedBankProvidersFromRegistry } from "../bank-sync/registry";
import type { BankConnectorRegistryMap } from "../bank-sync/types";
import { statementExpenseAmount } from "../imports/expense-amount";
import { isStatementPayment } from "../imports/statement-payment";
import { isIncomingCreditMovement } from "../imports/statement-treatment";
import { StoreError } from "../store-error";

export class PeriodLockError extends StoreError {}

function isValidIsoDate(value: unknown): value is string {
  return typeof value === "string" && isValidDateRange({ from: value, to: value }, "9999-12-31");
}

/**
 * Reads the company's current lock date with FOR SHARE so concurrent lock updates
 * serialise cleanly against in-flight financial writes.
 */
export async function readCompanyLockDate(
  client: PoolClient,
  companyId: string,
): Promise<string | null> {
  // Using to_jsonb keeps pre-0030 legacy migration fixtures working while still locking the company row FOR SHARE.
  const result = await client.query<{ lock_date: string | null }>(
    "SELECT to_jsonb(c)->>'books_locked_through' AS lock_date FROM company c WHERE c.id = $1 FOR SHARE",
    [companyId],
  );
  return result.rows[0]?.lock_date ?? null;
}

/**
 * Pure date assertion paired with `readCompanyLockDate` acquired at the start of a transaction.
 * Acquiring `company FOR SHARE` before any advisory or child-row locks prevents lock-order deadlocks.
 */
export function assertDatesAfterLock(
  lockDate: string | null,
  dates: string | readonly string[],
  createError: (message: string) => Error = (message) => new PeriodLockError("conflict", message),
): void {
  if (!lockDate) return;
  const list = typeof dates === "string" ? [dates] : dates;
  for (const date of list) {
    if (date <= lockDate) {
      throw createError(
        t("server.periodLocked", {
          date: formatDate(date),
          lockDate: formatDate(lockDate),
        }),
      );
    }
  }
}

/**
 * Guards any financial mutation whose effective date(s) must fall after books_locked_through.
 * Call only before acquiring child-row or advisory locks; otherwise call `readCompanyLockDate`
 * first and check dates with `assertDatesAfterLock`.
 */
export async function assertPeriodOpen(
  client: PoolClient,
  companyId: string,
  dates: string | readonly string[],
  createError: (message: string) => Error = (message) => new PeriodLockError("conflict", message),
): Promise<void> {
  const list = typeof dates === "string" ? [dates] : dates;
  if (!list.length) return;
  const lockDate = await readCompanyLockDate(client, companyId);
  assertDatesAfterLock(lockDate, list, createError);
}

async function queryHistory(client: PoolClient, companyId: string): Promise<PeriodLockEvent[]> {
  const rows = await client.query<{
    id: string;
    previous_lock_date: string | null;
    new_lock_date: string | null;
    reason: string | null;
    changed_by_name: string;
    changed_at: Date;
  }>(
    `SELECT e.id, e.previous_lock_date::text, e.new_lock_date::text, e.reason,
            u.name AS changed_by_name, e.changed_at
     FROM company_period_lock_event e
     JOIN "user" u ON u.id = e.changed_by
     WHERE e.company_id = $1
     ORDER BY e.changed_at DESC, e.id DESC
     LIMIT 50`,
    [companyId],
  );
  return rows.rows.map((row) => ({
    id: row.id,
    previousLockDate: row.previous_lock_date,
    newLockDate: row.new_lock_date,
    reason: row.reason,
    changedByName: row.changed_by_name,
    changedAt: row.changed_at.toISOString(),
  }));
}

export function periodLockStore(database: Pool, connectorRegistry?: BankConnectorRegistryMap) {
  const syncedProviders = syncedBankProvidersFromRegistry(connectorRegistry);
  const unavailable = () => new PeriodLockError("not-found", t("server.companyUnavailable"));
  const forbidden = () => new PeriodLockError("validation", t("server.insufficientPermission"));
  const write = companyWrite(database, unavailable, forbidden);
  const readOnly = companyReadOnly(database, unavailable);

  return {
    async loadPeriodLock(userId: string, companyId: string): Promise<PeriodLockSummary> {
      return readOnly(userId, companyId, async (client) => {
        const company = await client.query<{ lock_date: string | null }>(
          "SELECT books_locked_through::text AS lock_date FROM company WHERE id = $1",
          [companyId],
        );
        const history = await queryHistory(client, companyId);
        return {
          lockDate: company.rows[0]?.lock_date ?? null,
          history,
        };
      });
    },

    async loadReadiness(
      userId: string,
      companyId: string,
      throughDate: string,
    ): Promise<PeriodLockReadiness> {
      if (!isValidIsoDate(throughDate)) {
        throw new PeriodLockError("validation", t("server.periodLockDateInvalid"));
      }
      return readOnly(userId, companyId, async (client) => {
        const companyRes = await client.query<{
          vat_registered: boolean;
          vat_effective_from: string | null;
        }>("SELECT vat_registered, vat_effective_from::text FROM company WHERE id = $1", [
          companyId,
        ]);
        const vatRegistered = companyRes.rows[0]?.vat_registered ?? false;
        const vatEffectiveFrom = companyRes.rows[0]?.vat_effective_from ?? null;

        // 1) Unreviewed bank transactions on or before throughDate
        const bankRows = await client.query<{
          provider: string;
          type: string;
          amount: SerializedStatementRow["amount"];
          payment_amount: SerializedStatementRow["paymentAmount"];
          original_amount: SerializedStatementRow["originalAmount"];
          fee: SerializedStatementRow["fee"];
          exchange_rate: string | null;
        }>(
          `SELECT t.provider,
                  t.evidence->>'type' AS type,
                  t.evidence->'amount' AS amount,
                  t.evidence->'paymentAmount' AS payment_amount,
                  t.evidence->'originalAmount' AS original_amount,
                  t.evidence->'fee' AS fee,
                  t.evidence->>'exchangeRate' AS exchange_rate
           FROM statement_transaction t
           WHERE t.company_id = $1 AND t.completed_date <= $2::date
             AND NOT EXISTS (SELECT 1 FROM current_statement_expense e WHERE e.company_id = t.company_id AND e.transaction_id = t.id)
             AND NOT EXISTS (SELECT 1 FROM active_statement_treatment s WHERE s.company_id = t.company_id AND s.transaction_id = t.id)
             AND NOT EXISTS (SELECT 1 FROM active_stripe_payout_match sp WHERE sp.company_id = t.company_id AND sp.transaction_id = t.id)
             AND NOT EXISTS (SELECT 1 FROM active_director_loan_repayment r WHERE r.company_id = t.company_id AND r.transaction_id = t.id)
             AND NOT EXISTS (SELECT 1 FROM active_director_loan_advance a WHERE a.company_id = t.company_id AND a.transaction_id = t.id)
             AND NOT EXISTS (SELECT 1 FROM active_invoice_payment_match m WHERE m.company_id = t.company_id AND m.transaction_id = t.id)`,
          [companyId, throughDate],
        );
        let pendingBankTransactions = 0;
        for (const row of bankRows.rows) {
          const movement = {
            type: row.type,
            amount: row.amount,
            paymentAmount: row.payment_amount,
            originalAmount: row.original_amount,
            fee: row.fee,
            exchangeRate: row.exchange_rate,
          };
          if (
            statementExpenseAmount(row.provider, movement, syncedProviders) ||
            isStatementPayment(row.provider, movement.type, movement.amount, syncedProviders) ||
            isIncomingCreditMovement(row.provider, movement, syncedProviders)
          ) {
            pendingBankTransactions += 1;
          }
        }

        // 2) Draft invoices dated on or before throughDate
        const draftRes = await client.query<{ count: number }>(
          `SELECT count(*)::integer AS count
           FROM invoice
           WHERE company_id = $1 AND number IS NULL AND terms->>'issueDate' <= $2`,
          [companyId, throughDate],
        );
        const draftInvoices = draftRes.rows[0]?.count ?? 0;

        // 3) Unrated VAT items (aligned with vatReturnStore: bank/personal expenses, issued invoices, and credit notes)
        let unratedVatItems = 0;
        if (vatRegistered && (!vatEffectiveFrom || throughDate >= vatEffectiveFrom)) {
          const vatFrom = vatEffectiveFrom ?? "0001-01-01";
          const [bankUnrated, personalUnrated, issuedInvoices, creditNotes] = await Promise.all([
            client.query<{ count: number }>(
              `SELECT count(*)::integer AS count
               FROM current_statement_expense e
               WHERE e.company_id = $1
                 AND e.expense_date BETWEEN $2::date AND $3::date
                 AND e.vat_rate_id IS NULL
                 AND NOT EXISTS (SELECT 1 FROM active_director_loan_repayment r WHERE r.company_id = e.company_id AND r.transaction_id = e.transaction_id)
                 AND NOT EXISTS (SELECT 1 FROM active_director_loan_advance a WHERE a.company_id = e.company_id AND a.transaction_id = e.transaction_id)
                 AND NOT EXISTS (SELECT 1 FROM active_invoice_payment_match m WHERE m.company_id = e.company_id AND m.transaction_id = e.transaction_id)`,
              [companyId, vatFrom, throughDate],
            ),
            client.query<{ count: number }>(
              `SELECT count(*)::integer AS count
               FROM personal_expense p
               WHERE p.company_id = $1
                 AND p.expense_date BETWEEN $2::date AND $3::date
                 AND p.vat_rate_id IS NULL
                 AND NOT EXISTS (
                   SELECT 1 FROM personal_expense_reversal r
                   WHERE r.company_id = p.company_id AND r.expense_id = p.id
                 )`,
              [companyId, vatFrom, throughDate],
            ),
            client.query<{ terms: Invoice }>(
              `SELECT i.terms
               FROM invoice i
               WHERE i.company_id = $1
                 AND i.number IS NOT NULL
                 AND i.terms->>'issueDate' BETWEEN $2 AND $3
                 AND NOT EXISTS (SELECT 1 FROM invoice_void v WHERE v.company_id = i.company_id AND v.invoice_id = i.id)`,
              [companyId, vatFrom, throughDate],
            ),
            client.query<{ terms: Invoice }>(
              `SELECT cn.terms
               FROM invoice_credit_note cn
               WHERE cn.company_id = $1
                 AND cn.issue_date BETWEEN $2::date AND $3::date`,
              [companyId, vatFrom, throughDate],
            ),
          ]);
          unratedVatItems += bankUnrated.rows[0]?.count ?? 0;
          unratedVatItems += personalUnrated.rows[0]?.count ?? 0;
          for (const doc of [...issuedInvoices.rows, ...creditNotes.rows]) {
            const sections = doc.terms.sections ?? [];
            const lines = sections.flatMap((section) => section.lines);
            if (!lines.length || lines.some((line) => !line.tax)) {
              unratedVatItems += 1;
            }
          }
        }

        return {
          throughDate,
          pendingBankTransactions,
          draftInvoices,
          unratedVatItems,
          totalWarnings: pendingBankTransactions + draftInvoices + unratedVatItems,
        };
      });
    },

    async updateLockDate(
      userId: string,
      companyId: string,
      input: UpdateLockDateInput,
    ): Promise<PeriodLockSummary> {
      const nextLockDate =
        input?.lockDate === null || input?.lockDate === ""
          ? null
          : typeof input?.lockDate === "string"
            ? input.lockDate.trim()
            : undefined;
      if (nextLockDate === undefined || (nextLockDate !== null && !isValidIsoDate(nextLockDate))) {
        throw new PeriodLockError("validation", t("server.periodLockDateInvalid"));
      }
      const rawReason = input?.reason;
      if (rawReason !== undefined && typeof rawReason !== "string") {
        throw new PeriodLockError("validation", t("server.periodLockReasonRequired"));
      }
      const trimmedReason = rawReason?.trim() || null;
      if (trimmedReason && trimmedReason.length > MAX_LOCK_REASON_LENGTH) {
        throw new PeriodLockError("validation", t("server.periodLockNoteTooLong"));
      }

      return write(userId, companyId, "periodLock.manage", async (client) => {
        const locked = await client.query<{ lock_date: string | null }>(
          "SELECT books_locked_through::text AS lock_date FROM company WHERE id = $1 FOR UPDATE",
          [companyId],
        );
        const previousLockDate = locked.rows[0]?.lock_date ?? null;
        if (previousLockDate === nextLockDate) {
          return {
            lockDate: previousLockDate,
            history: await queryHistory(client, companyId),
          };
        }
        if (isReopeningLock(previousLockDate, nextLockDate) && !trimmedReason) {
          throw new PeriodLockError("validation", t("server.periodLockReasonRequired"));
        }

        await client.query("UPDATE company SET books_locked_through = $2::date WHERE id = $1", [
          companyId,
          nextLockDate,
        ]);
        await client.query(
          `INSERT INTO company_period_lock_event (
             id, company_id, previous_lock_date, new_lock_date, reason, changed_by
           ) VALUES ($1, $2, $3::date, $4::date, $5, $6)`,
          [randomUUID(), companyId, previousLockDate, nextLockDate, trimmedReason, userId],
        );
        return {
          lockDate: nextLockDate,
          history: await queryHistory(client, companyId),
        };
      });
    },
  };
}
