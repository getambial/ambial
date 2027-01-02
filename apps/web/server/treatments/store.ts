import "server-only";

import { randomUUID } from "node:crypto";
import type { CountryPackRegistry } from "@ambial/core/country";
import { deserializeMoney } from "@ambial/core/money";
import type { Currency } from "@ambial/core/money";
import type { Pool, PoolClient } from "pg";
import { t } from "@/i18n/server";
import { isBusinessProfile } from "../../lib/business-profile";
import { type CompanyRole, getCompanyCapabilities } from "../../lib/company-capabilities";
import { countryPackRegistry } from "../../lib/country-packs";
import type { SerializedStatementRow } from "../../lib/statement-import";
import {
  type BankTreatment,
  type BankTreatmentKind,
  MAX_REVERSAL_REASON_LENGTH,
  MAX_TREATMENT_NOTE_LENGTH,
  type RecordBankTreatmentInput,
  type ReverseBankExpenseInput,
  type ReverseBankTreatmentInput,
} from "../../lib/treatments";
import { companyWrite } from "../company-transaction";
import { syncedBankProvidersFromRegistry } from "../bank-sync/registry";
import type { BankConnectorRegistryMap } from "../bank-sync/types";
import { activeExpenseCategory, ExpenseStoreError } from "../expenses/approval";
import { findActiveClassification } from "../imports/classification-guard";
import { eligibleBankTreatments } from "../imports/statement-treatment";
import { assertDatesAfterLock, readCompanyLockDate } from "../period-locks/store";
import { BankTreatmentError } from "./error";

const validKinds = new Set<BankTreatmentKind>([
  "other-income",
  "expense-refund",
  "dividend",
  "tax-payment",
  "owner-drawings",
  "owner-capital",
]);

function validateReason(reason: unknown): string {
  if (typeof reason !== "string") {
    throw new BankTreatmentError("validation", t("server.reversalReasonRequired"));
  }
  const trimmed = reason.trim();
  if (!trimmed || trimmed.length > MAX_REVERSAL_REASON_LENGTH) {
    throw new BankTreatmentError("validation", t("server.reversalReasonRequired"));
  }
  return trimmed;
}

async function loadCompanyProfileLocked(
  client: PoolClient,
  companyId: string,
  registry: CountryPackRegistry,
) {
  const result = await client.query<{
    country_code: string | null;
    business_type: string | null;
  }>("SELECT country_code, business_type FROM company WHERE id = $1 FOR SHARE", [companyId]);
  const row = result.rows[0];
  const candidate =
    row?.country_code && row?.business_type
      ? { countryCode: row.country_code, businessType: row.business_type }
      : null;
  return isBusinessProfile(candidate, registry) ? candidate : null;
}

function assertTreatmentCapability(
  businessProfile: { countryCode: string; businessType: string } | null,
  role: CompanyRole,
  feature: "dividends" | "ownerEquity",
  registry: CountryPackRegistry,
) {
  const caps = getCompanyCapabilities({ company: { businessProfile }, role, registry });
  const action = feature === "dividends" ? caps.dividends.create : caps.ownerEquity.create;
  if (action.status !== "allowed") {
    if (action.reason === "insufficient-permission") {
      throw new BankTreatmentError("validation", t("server.insufficientPermission"));
    }
    throw new BankTreatmentError(
      "validation",
      feature === "dividends"
        ? t("server.treatmentDividendProfileRequired")
        : t("server.treatmentOwnerEquityProfileRequired"),
    );
  }
}

export function bankTreatmentStore(
  database: Pool,
  registry: CountryPackRegistry = countryPackRegistry,
  connectorRegistry?: BankConnectorRegistryMap,
) {
  const syncedProviders = syncedBankProvidersFromRegistry(connectorRegistry);
  const write = companyWrite(
    database,
    () => new BankTreatmentError("not-found", t("server.companyUnavailable")),
    () => new BankTreatmentError("validation", t("server.insufficientPermission")),
  );

  return {
    async recordTreatment(
      userId: string,
      companyId: string,
      input: RecordBankTreatmentInput,
    ): Promise<BankTreatment> {
      return write(userId, companyId, "bookkeeping.write", async (client, role) => {
        if (!input || typeof input.approvalId !== "string" || !input.approvalId.trim()) {
          throw new BankTreatmentError("validation", t("server.treatmentApprovalRequired"));
        }
        if (
          typeof input.transactionId !== "string" ||
          !input.transactionId.trim() ||
          typeof input.evidenceHash !== "string" ||
          !input.evidenceHash.trim()
        ) {
          throw new BankTreatmentError("validation", t("server.treatmentApprovalRequired"));
        }
        if (!validKinds.has(input.kind)) {
          throw new BankTreatmentError("validation", t("server.treatmentKindInvalid"));
        }
        if (
          input.note !== undefined &&
          (typeof input.note !== "string" || input.note.length > MAX_TREATMENT_NOTE_LENGTH)
        ) {
          throw new BankTreatmentError("validation", t("server.treatmentNoteTooLong"));
        }
        const note = input.note?.trim() || null;

        // Idempotency check by (company_id, approved_by, approval_id)
        const existingApproval = await client.query<{
          id: string;
          transaction_id: string;
          evidence_hash: string;
          kind: BankTreatmentKind;
          category: string | null;
          category_name: string | null;
          note: string | null;
          currency: Currency;
          minor_units: string;
          approved_at: Date;
        }>(
          `SELECT s.id, s.transaction_id, s.evidence_hash, s.kind, s.category, c.name AS category_name,
                  s.note, s.currency, s.minor_units, s.approved_at
           FROM statement_treatment s
           LEFT JOIN company_expense_category c ON c.company_id = s.company_id AND c.id = s.category
           WHERE s.company_id = $1 AND s.approved_by = $2 AND s.approval_id = $3`,
          [companyId, userId, input.approvalId],
        );
        const prior = existingApproval.rows[0];
        if (prior) {
          const expectedCategory =
            input.kind === "expense-refund" ? (input.category ?? null) : null;
          if (
            prior.transaction_id !== input.transactionId ||
            prior.evidence_hash !== input.evidenceHash ||
            prior.kind !== input.kind ||
            prior.category !== expectedCategory ||
            prior.note !== note
          ) {
            throw new BankTreatmentError("conflict", t("server.treatmentApprovalConflict"));
          }
          return {
            id: prior.id,
            kind: prior.kind,
            category: prior.category,
            categoryName: prior.category_name,
            note: prior.note,
            amount: { currency: prior.currency, minorUnits: prior.minor_units },
            approvedAt: prior.approved_at.toISOString(),
          };
        }

        // Acquire company FOR SHARE before statement_transaction FOR UPDATE to match global lock order.
        const companyProfile =
          input.kind === "dividend" ||
          input.kind === "owner-drawings" ||
          input.kind === "owner-capital"
            ? await loadCompanyProfileLocked(client, companyId, registry)
            : null;

        const lockDate = await readCompanyLockDate(client, companyId);
        const txResult = await client.query<{
          evidence: SerializedStatementRow;
          evidence_hash: string;
          provider: string;
        }>(
          "SELECT evidence, evidence_hash, provider FROM statement_transaction WHERE company_id = $1 AND id = $2 FOR UPDATE",
          [companyId, input.transactionId],
        );
        const tx = txResult.rows[0];
        if (!tx) throw new BankTreatmentError("not-found", t("server.transactionUnavailable"));
        if (tx.evidence_hash !== input.evidenceHash) {
          throw new BankTreatmentError("conflict", t("server.transactionEvidenceChanged"));
        }
        assertDatesAfterLock(
          lockDate,
          tx.evidence.completedDate,
          (message) => new BankTreatmentError("conflict", message),
        );

        const allowed = eligibleBankTreatments(tx.provider, tx.evidence, syncedProviders);
        if (!allowed.includes(input.kind)) {
          throw new BankTreatmentError("validation", t("server.treatmentIneligible"));
        }

        if (input.kind === "dividend") {
          assertTreatmentCapability(companyProfile, role, "dividends", registry);
        }
        if (input.kind === "owner-drawings" || input.kind === "owner-capital") {
          assertTreatmentCapability(companyProfile, role, "ownerEquity", registry);
        }

        let categoryId: string | null = null;
        let categoryName: string | null = null;
        if (input.kind === "expense-refund") {
          if (typeof input.category !== "string" || !input.category.trim()) {
            throw new BankTreatmentError("validation", t("server.expenseCategoryRequired"));
          }
          try {
            categoryName = await activeExpenseCategory(client, companyId, {
              category: input.category,
              categoryName: input.categoryName ?? "",
            });
          } catch (error) {
            if (error instanceof ExpenseStoreError) {
              throw new BankTreatmentError(error.code, error.message);
            }
            throw error;
          }
          categoryId = input.category;
        }

        const conflict = await findActiveClassification(client, companyId, [input.transactionId]);
        if (conflict) {
          throw new BankTreatmentError("conflict", t("server.treatmentAlreadyClassified"));
        }

        const movement = deserializeMoney(tx.evidence.amount);
        const magnitude = movement.minorUnits < 0n ? -movement.minorUnits : movement.minorUnits;
        const id = randomUUID();
        const inserted = await client.query<{ approved_at: Date }>(
          `INSERT INTO statement_treatment (
             id, company_id, transaction_id, evidence_hash, kind, category,
             currency, minor_units, treatment_date, description, note, approved_by, approval_id
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
           RETURNING approved_at`,
          [
            id,
            companyId,
            input.transactionId,
            input.evidenceHash,
            input.kind,
            categoryId,
            movement.currency,
            magnitude.toString(),
            tx.evidence.completedDate,
            tx.evidence.description,
            note,
            userId,
            input.approvalId,
          ],
        );
        return {
          id,
          kind: input.kind,
          category: categoryId,
          categoryName,
          note,
          amount: { currency: movement.currency, minorUnits: magnitude.toString() },
          approvedAt: (inserted.rows[0]?.approved_at ?? new Date()).toISOString(),
        };
      });
    },

    async reverseTreatment(
      userId: string,
      companyId: string,
      input: ReverseBankTreatmentInput,
    ): Promise<void> {
      return write(userId, companyId, "bookkeeping.write", async (client) => {
        const reason = validateReason(input?.reason);
        if (
          typeof input?.transactionId !== "string" ||
          !input.transactionId.trim() ||
          typeof input?.treatmentId !== "string" ||
          !input.treatmentId.trim() ||
          typeof input?.evidenceHash !== "string" ||
          !input.evidenceHash.trim()
        ) {
          throw new BankTreatmentError("validation", t("server.treatmentNotFound"));
        }
        const lockDate = await readCompanyLockDate(client, companyId);
        const tx = await client.query<{ evidence_hash: string; completed_date: string }>(
          "SELECT evidence_hash, completed_date::text FROM statement_transaction WHERE company_id = $1 AND id = $2 FOR UPDATE",
          [companyId, input.transactionId],
        );
        if (!tx.rows[0])
          throw new BankTreatmentError("not-found", t("server.transactionUnavailable"));
        if (tx.rows[0].evidence_hash !== input.evidenceHash) {
          throw new BankTreatmentError("conflict", t("server.transactionEvidenceChanged"));
        }
        const existing = await client.query<{
          id: string;
          kind: BankTreatmentKind;
          active: boolean;
        }>(
          "SELECT id, kind, active FROM statement_treatment WHERE company_id = $1 AND id = $2 AND transaction_id = $3 FOR UPDATE",
          [companyId, input.treatmentId, input.transactionId],
        );
        const treatment = existing.rows[0];
        if (!treatment?.active) {
          const priorReversal = await client.query<{ reversed_by: string; reason: string }>(
            `SELECT reversed_by, reason
             FROM statement_treatment_reversal
             WHERE company_id = $1 AND treatment_id = $2 AND transaction_id = $3`,
            [companyId, input.treatmentId, input.transactionId],
          );
          const prior = priorReversal.rows[0];
          if (prior && prior.reversed_by === userId && prior.reason === reason) {
            return;
          }
          throw new BankTreatmentError("conflict", t("server.treatmentNotFound"));
        }
        assertDatesAfterLock(
          lockDate,
          tx.rows[0].completed_date,
          (message) => new BankTreatmentError("conflict", message),
        );
        await client.query(
          "UPDATE statement_treatment SET active = false WHERE company_id = $1 AND id = $2",
          [companyId, treatment.id],
        );
        await client.query(
          `INSERT INTO statement_treatment_reversal (
             id, company_id, treatment_id, transaction_id, kind, reason, reversed_by
           ) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [
            randomUUID(),
            companyId,
            treatment.id,
            input.transactionId,
            treatment.kind,
            reason,
            userId,
          ],
        );
      });
    },

    async reverseExpense(
      userId: string,
      companyId: string,
      input: ReverseBankExpenseInput,
    ): Promise<void> {
      return write(userId, companyId, "bookkeeping.write", async (client) => {
        const reason = validateReason(input?.reason);
        if (
          typeof input?.transactionId !== "string" ||
          !input.transactionId.trim() ||
          typeof input?.evidenceHash !== "string" ||
          !input.evidenceHash.trim()
        ) {
          throw new BankTreatmentError("validation", t("server.expenseNotFoundToReverse"));
        }
        const lockDate = await readCompanyLockDate(client, companyId);
        const tx = await client.query<{ evidence_hash: string; completed_date: string }>(
          "SELECT evidence_hash, completed_date::text FROM statement_transaction WHERE company_id = $1 AND id = $2 FOR UPDATE",
          [companyId, input.transactionId],
        );
        if (!tx.rows[0])
          throw new BankTreatmentError("not-found", t("server.transactionUnavailable"));
        if (tx.rows[0].evidence_hash !== input.evidenceHash) {
          throw new BankTreatmentError("conflict", t("server.transactionEvidenceChanged"));
        }
        const requestedGeneration = input.approvalGeneration;
        if (!Number.isInteger(requestedGeneration) || requestedGeneration < 1) {
          throw new BankTreatmentError("validation", t("server.expenseReversalGenerationRequired"));
        }
        const lockedExpense = await client.query<{
          active: boolean;
          approval_generation: number;
        }>(
          `SELECT active, approval_generation
           FROM statement_expense
           WHERE company_id = $1 AND transaction_id = $2
           FOR UPDATE`,
          [companyId, input.transactionId],
        );
        const lockedRow = lockedExpense.rows[0];
        if (!lockedRow?.active || lockedRow.approval_generation !== requestedGeneration) {
          const priorReversal = await client.query<{ reversed_by: string; reason: string }>(
            `SELECT reversed_by, reason
             FROM statement_expense_reversal
             WHERE company_id = $1 AND transaction_id = $2 AND approval_generation = $3`,
            [companyId, input.transactionId, requestedGeneration],
          );
          const existing = priorReversal.rows[0];
          if (existing && existing.reversed_by === userId && existing.reason === reason) {
            return;
          }
          throw new BankTreatmentError("conflict", t("server.expenseNotFoundToReverse"));
        }
        assertDatesAfterLock(
          lockDate,
          tx.rows[0].completed_date,
          (message) => new BankTreatmentError("conflict", message),
        );
        const current = await client.query<{
          category: string;
          category_name: string | null;
          expense_description: string | null;
          evidence_hash: string;
          currency: string;
          minor_units: string;
          expense_date: string;
          approved_by: string;
          approved_at: string;
          vat_rate_id: string | null;
          net_minor_units: string | null;
          vat_minor_units: string | null;
          reverse_charge_vat_minor_units: string | null;
          vat_rate_code: string | null;
          vat_rate_name: string | null;
          vat_rate_percentage: string | null;
          vat_treatment: string | null;
          vat_recoverable: boolean | null;
          approval_generation: number;
        }>(
          `SELECT e.category, c.name AS category_name, e.expense_description, e.evidence_hash,
                  e.currency, e.minor_units, e.expense_date::text, e.approved_by, e.approved_at::text AS approved_at,
                  e.vat_rate_id, e.net_minor_units, e.vat_minor_units, e.reverse_charge_vat_minor_units,
                  e.vat_rate_code, e.vat_rate_name, e.vat_rate_percentage, e.vat_treatment, e.vat_recoverable,
                  e.approval_generation
           FROM current_statement_expense e
           LEFT JOIN company_expense_category c ON c.company_id = e.company_id AND c.id = e.category
           WHERE e.company_id = $1 AND e.transaction_id = $2`,
          [companyId, input.transactionId],
        );
        const expense = current.rows[0];
        if (!expense || expense.approval_generation !== requestedGeneration) {
          throw new BankTreatmentError("conflict", t("server.expenseNotFoundToReverse"));
        }
        await client.query(
          `INSERT INTO statement_expense_reversal (
             id, company_id, transaction_id, previous_category, previous_category_name,
             previous_description, evidence_hash, currency, minor_units, expense_date,
             originally_approved_by, originally_approved_at, reason, reversed_by,
             vat_rate_id, net_minor_units, vat_minor_units, reverse_charge_vat_minor_units,
             vat_rate_code, vat_rate_name, vat_rate_percentage, vat_treatment, vat_recoverable,
             approval_generation
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::timestamptz,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)`,
          [
            randomUUID(),
            companyId,
            input.transactionId,
            expense.category,
            expense.category_name ?? "Category unavailable",
            expense.expense_description,
            expense.evidence_hash,
            expense.currency,
            expense.minor_units,
            expense.expense_date,
            expense.approved_by,
            expense.approved_at,
            reason,
            userId,
            expense.vat_rate_id,
            expense.net_minor_units,
            expense.vat_minor_units,
            expense.reverse_charge_vat_minor_units,
            expense.vat_rate_code,
            expense.vat_rate_name,
            expense.vat_rate_percentage,
            expense.vat_treatment,
            expense.vat_recoverable,
            expense.approval_generation,
          ],
        );
        await client.query(
          "UPDATE statement_expense SET active = false WHERE company_id = $1 AND transaction_id = $2",
          [companyId, input.transactionId],
        );
      });
    },
  };
}
