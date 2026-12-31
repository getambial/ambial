import "server-only";

import { randomUUID } from "node:crypto";
import type { Currency } from "@ambial/core/money";
import type { Pool, PoolClient } from "pg";
import { t } from "@/i18n/server";
import {
  type ApplyBankRuleBatchInput,
  type BankRule,
  type BankRuleInput,
  type BankRuleMatchField,
  type BankRuleMatchOperator,
  isVatApplicableForDate,
  matchBankRuleForTransaction,
  normalizeBankRuleInput,
} from "../../lib/bank-rules";
import { type CompanyRole, hasCompanyPermission } from "../../lib/company-capabilities";
import { isDateLocked } from "../../lib/period-locks";
import type { SerializedStatementRow, StatementProvider } from "../../lib/statement-import";
import { getCountryVatRate } from "../../lib/vat";
import { companyReadOnly, companyTransaction } from "../company-transaction";
import {
  activeExpenseCategory,
  ExpenseStoreError,
  type ExpenseTransaction,
  insertExpense,
  validateExpenseDetails,
} from "../expenses/approval";
import { findActiveClassification } from "../imports/classification-guard";
import { statementExpenseAmount } from "../imports/expense-amount";
import { assertDatesAfterLock, readCompanyLockDate } from "../period-locks/store";
import { StoreError } from "../store-error";

export class BankRuleError extends StoreError {}

type BankRuleRow = {
  id: string;
  company_id: string;
  name: string;
  position: number;
  enabled: boolean;
  auto_approve: boolean;
  action_type: "expense";
  match_field: BankRuleMatchField;
  match_operator: BankRuleMatchOperator;
  match_value: string;
  account_filter: string | null;
  currency_filter: Currency | null;
  min_amount_minor: string | null;
  max_amount_minor: string | null;
  category_id: string;
  category_name: string;
  category_archived: boolean;
  vat_rate_id: string | null;
  expense_description: string | null;
  created_at: Date;
  updated_at: Date;
};

function mapRuleRow(row: BankRuleRow): BankRule {
  return {
    id: row.id,
    companyId: row.company_id,
    name: row.name,
    position: row.position,
    enabled: row.enabled,
    autoApprove: row.auto_approve,
    actionType: row.action_type,
    matchField: row.match_field,
    matchOperator: row.match_operator,
    matchValue: row.match_value,
    accountFilter: row.account_filter,
    currencyFilter: row.currency_filter,
    minAmountMinor: row.min_amount_minor,
    maxAmountMinor: row.max_amount_minor,
    categoryId: row.category_id,
    categoryName: row.category_name,
    categoryArchived: row.category_archived,
    vatRateId: row.vat_rate_id,
    expenseDescription: row.expense_description,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

async function queryCompanyBankRules(client: PoolClient, companyId: string): Promise<BankRule[]> {
  const result = await client.query<BankRuleRow>(
    `SELECT r.id, r.company_id, r.name, r.position, r.enabled, r.auto_approve, r.action_type,
            r.match_field, r.match_operator, r.match_value, r.account_filter, r.currency_filter,
            r.min_amount_minor, r.max_amount_minor, r.category_id,
            c.name AS category_name, c.archived AS category_archived,
            r.vat_rate_id, r.expense_description, r.created_at, r.updated_at
     FROM bank_rule r
     JOIN company_expense_category c
       ON c.company_id = r.company_id AND c.id = r.category_id
     WHERE r.company_id = $1
     ORDER BY r.position ASC, r.created_at ASC, r.id ASC`,
    [companyId],
  );
  return result.rows.map(mapRuleRow);
}

async function verifyRuleTarget(
  client: PoolClient,
  companyId: string,
  categoryId: string,
  vatRateId: string | null,
): Promise<{ categoryName: string }> {
  const catRes = await client.query<{ name: string; archived: boolean }>(
    `SELECT name, archived
     FROM company_expense_category
     WHERE company_id = $1 AND id = $2
     FOR SHARE`,
    [companyId, categoryId],
  );
  const category = catRes.rows[0];
  if (!category || category.archived) {
    throw new BankRuleError("validation", t("server.expenseCategoryInactive"));
  }

  if (vatRateId) {
    const companyRes = await client.query<{
      country_code: string | null;
      vat_registered: boolean;
    }>("SELECT country_code, vat_registered FROM company WHERE id = $1", [companyId]);
    const company = companyRes.rows[0];
    if (!company?.vat_registered || !getCountryVatRate(company.country_code, vatRateId)) {
      throw new BankRuleError("validation", t("server.vatRateInvalid"));
    }
  }

  return { categoryName: category.name };
}

export type AutoApproveInsertedRow = {
  id: string;
  evidence: SerializedStatementRow;
  evidence_hash: string;
};

/**
 * Evaluates active bank rules against newly inserted statement transactions inside the caller's
 * PostgreSQL transaction (caller MUST already hold `company FOR UPDATE`).
 *
 * Accounting safety invariants:
 * - Evaluates ALL enabled non-archived rules in strict priority order so a higher-priority
 *   suggest-only rule blocks a lower-priority auto-approve rule from firing.
 * - Never auto-approves locked dates, incoming credits/exchanges, or transactions whose rule
 *   specifies a VAT rate on a date before VAT registration (leaves those for manual review).
 * - Writes `bank_rule_id`, `bank_rule_name`, and `auto_approved = true` onto `statement_expense`.
 */
export async function applyAutoApproveBankRules(
  client: PoolClient,
  params: {
    companyId: string;
    userId: string;
    role: CompanyRole;
    provider: StatementProvider;
    insertedTransactions: readonly AutoApproveInsertedRow[];
  },
): Promise<number> {
  if (!params.insertedTransactions.length) return 0;
  if (!hasCompanyPermission(params.role, "bookkeeping.write")) return 0;

  // Keep pre-0035 legacy migration fixtures working cleanly.
  const tableCheck = await client.query<{ reg: string | null }>(
    "SELECT to_regclass('bank_rule')::text AS reg",
  );
  if (!tableCheck.rows[0]?.reg) return 0;

  const rules = await queryCompanyBankRules(client, params.companyId);
  const candidateRules = rules.filter((rule) => rule.enabled && !rule.categoryArchived);
  if (!candidateRules.some((rule) => rule.autoApprove)) return 0;

  // Lock referenced categories FOR SHARE in sorted ID order so concurrent category archiving
  // cannot race with auto-approval under PostgreSQL READ COMMITTED.
  const referencedCategoryIds = [...new Set(candidateRules.map((rule) => rule.categoryId))].sort();
  const lockedCatRes = await client.query<{ id: string; name: string; archived: boolean }>(
    `SELECT id, name, archived
     FROM company_expense_category
     WHERE company_id = $1 AND id = ANY($2::text[])
     ORDER BY id
     FOR SHARE`,
    [params.companyId, referencedCategoryIds],
  );
  const lockedCatById = new Map(lockedCatRes.rows.map((row) => [row.id, row]));
  const activeRules = candidateRules.flatMap((rule) => {
    const cat = lockedCatById.get(rule.categoryId);
    if (!cat || cat.archived) return [];
    return [{ ...rule, categoryName: cat.name, categoryArchived: false }];
  });
  if (!activeRules.some((rule) => rule.autoApprove)) return 0;

  const companyRes = await client.query<{
    country_code: string | null;
    vat_registered: boolean;
    vat_effective_from: string | null;
    books_locked_through: string | null;
  }>(
    `SELECT country_code, vat_registered, vat_effective_from::text, books_locked_through::text
     FROM company
     WHERE id = $1`,
    [params.companyId],
  );
  const company = companyRes.rows[0];
  if (!company) return 0;

  const vatSettings = {
    registered: company.vat_registered,
    effectiveFrom: company.vat_effective_from,
  };
  const lockDate = company.books_locked_through;

  const ordered = [...params.insertedTransactions].sort((a, b) => a.id.localeCompare(b.id));
  let autoApprovedCount = 0;

  for (const tx of ordered) {
    if (isDateLocked(tx.evidence.completedDate, lockDate)) continue;
    const expenseAmount = statementExpenseAmount(params.provider, tx.evidence);
    if (!expenseAmount) continue;

    const match = matchBankRuleForTransaction(
      {
        id: tx.id,
        description: tx.evidence.description,
        reference: tx.evidence.reference,
        account: tx.evidence.account,
        amount: tx.evidence.amount,
        completedDate: tx.evidence.completedDate,
      },
      activeRules,
      { vatSettings },
    );
    if (!match?.rule.autoApprove) continue;
    // Never silently drop a rule's VAT rate on a pre-registration transaction: leave in To review.
    if (match.vatSkippedForDate) continue;
    if (
      match.effectiveVatRateId &&
      !getCountryVatRate(company.country_code, match.effectiveVatRateId)
    ) {
      continue;
    }

    await insertExpense(
      client,
      params.userId,
      params.companyId,
      {
        transactionId: tx.id,
        evidenceHash: tx.evidence_hash,
        category: match.rule.categoryId,
        categoryName: match.rule.categoryName,
        ...(match.effectiveVatRateId ? { vatRateId: match.effectiveVatRateId } : {}),
        ...(match.rule.expenseDescription
          ? { expenseDescription: match.rule.expenseDescription }
          : {}),
      },
      {
        evidence: tx.evidence,
        evidence_hash: tx.evidence_hash,
        provider: params.provider,
      },
      match.rule.expenseDescription,
      match.rule.categoryName,
      {
        ruleId: match.rule.id,
        ruleName: match.rule.name,
        autoApproved: true,
      },
      params.role,
    );
    autoApprovedCount += 1;
  }

  return autoApprovedCount;
}

export function bankRuleStore(database: Pool) {
  const scoped = companyTransaction(
    database,
    () => new BankRuleError("not-found", t("server.companyUnavailable")),
  );
  const readOnly = companyReadOnly(
    database,
    () => new BankRuleError("not-found", t("server.companyUnavailable")),
  );

  return {
    async listBankRules(userId: string, companyId: string): Promise<BankRule[]> {
      return readOnly(userId, companyId, (client) => queryCompanyBankRules(client, companyId));
    },

    async createBankRule(
      userId: string,
      companyId: string,
      input: BankRuleInput,
    ): Promise<BankRule> {
      const normalized = normalizeBankRuleInput(input);
      if (!normalized.ok) {
        throw new BankRuleError("validation", normalized.error);
      }
      const data = normalized.value;
      return scoped(userId, companyId, async (client, role) => {
        if (!hasCompanyPermission(role, "bookkeeping.write")) {
          throw new BankRuleError("validation", t("server.insufficientPermission"));
        }
        await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
        await verifyRuleTarget(client, companyId, data.categoryId, data.vatRateId);
        const posRes = await client.query<{ next_pos: number }>(
          "SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM bank_rule WHERE company_id = $1",
          [companyId],
        );
        const nextPos = posRes.rows[0]?.next_pos ?? 0;
        const id = randomUUID();
        await client.query(
          `INSERT INTO bank_rule (
             id, company_id, name, position, enabled, auto_approve, action_type,
             match_field, match_operator, match_value,
             account_filter, currency_filter, min_amount_minor, max_amount_minor,
             category_id, vat_rate_id, expense_description, created_by
           ) VALUES ($1,$2,$3,$4,$5,$6,'expense',$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
          [
            id,
            companyId,
            data.name,
            nextPos,
            data.enabled,
            data.autoApprove,
            data.matchField,
            data.matchOperator,
            data.matchValue,
            data.accountFilter,
            data.currencyFilter,
            data.minAmountMinor,
            data.maxAmountMinor,
            data.categoryId,
            data.vatRateId,
            data.expenseDescription,
            userId,
          ],
        );
        const rules = await queryCompanyBankRules(client, companyId);
        const created = rules.find((rule) => rule.id === id);
        if (!created) throw new BankRuleError("not-found", t("server.bankRuleUnavailable"));
        return created;
      });
    },

    async updateBankRule(
      userId: string,
      companyId: string,
      ruleId: string,
      input: BankRuleInput,
    ): Promise<BankRule> {
      if (typeof ruleId !== "string" || !ruleId.trim()) {
        throw new BankRuleError("not-found", t("server.bankRuleUnavailable"));
      }
      const normalized = normalizeBankRuleInput(input);
      if (!normalized.ok) {
        throw new BankRuleError("validation", normalized.error);
      }
      const data = normalized.value;
      return scoped(userId, companyId, async (client, role) => {
        if (!hasCompanyPermission(role, "bookkeeping.write")) {
          throw new BankRuleError("validation", t("server.insufficientPermission"));
        }
        await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
        const existing = await client.query<{ id: string }>(
          "SELECT id FROM bank_rule WHERE company_id = $1 AND id = $2 FOR UPDATE",
          [companyId, ruleId],
        );
        if (!existing.rows[0]) {
          throw new BankRuleError("not-found", t("server.bankRuleUnavailable"));
        }
        await verifyRuleTarget(client, companyId, data.categoryId, data.vatRateId);
        await client.query(
          `UPDATE bank_rule
           SET name = $3, enabled = $4, auto_approve = $5,
               match_field = $6, match_operator = $7, match_value = $8,
               account_filter = $9, currency_filter = $10,
               min_amount_minor = $11, max_amount_minor = $12,
               category_id = $13, vat_rate_id = $14, expense_description = $15,
               updated_at = CURRENT_TIMESTAMP
           WHERE company_id = $1 AND id = $2`,
          [
            companyId,
            ruleId,
            data.name,
            data.enabled,
            data.autoApprove,
            data.matchField,
            data.matchOperator,
            data.matchValue,
            data.accountFilter,
            data.currencyFilter,
            data.minAmountMinor,
            data.maxAmountMinor,
            data.categoryId,
            data.vatRateId,
            data.expenseDescription,
          ],
        );
        const rules = await queryCompanyBankRules(client, companyId);
        const updated = rules.find((rule) => rule.id === ruleId);
        if (!updated) throw new BankRuleError("not-found", t("server.bankRuleUnavailable"));
        return updated;
      });
    },

    async deleteBankRule(userId: string, companyId: string, ruleId: string): Promise<void> {
      if (typeof ruleId !== "string" || !ruleId.trim()) {
        throw new BankRuleError("not-found", t("server.bankRuleUnavailable"));
      }
      return scoped(userId, companyId, async (client, role) => {
        if (!hasCompanyPermission(role, "bookkeeping.write")) {
          throw new BankRuleError("validation", t("server.insufficientPermission"));
        }
        await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
        const deleted = await client.query(
          "DELETE FROM bank_rule WHERE company_id = $1 AND id = $2",
          [companyId, ruleId],
        );
        if (!deleted.rowCount) {
          throw new BankRuleError("not-found", t("server.bankRuleUnavailable"));
        }
      });
    },

    async reorderBankRules(
      userId: string,
      companyId: string,
      orderedRuleIds: readonly string[],
    ): Promise<BankRule[]> {
      if (
        !Array.isArray(orderedRuleIds) ||
        orderedRuleIds.some((id) => typeof id !== "string" || !id.trim()) ||
        new Set(orderedRuleIds).size !== orderedRuleIds.length
      ) {
        throw new BankRuleError("validation", t("server.bankRuleOrderInvalid"));
      }
      return scoped(userId, companyId, async (client, role) => {
        if (!hasCompanyPermission(role, "bookkeeping.write")) {
          throw new BankRuleError("validation", t("server.insufficientPermission"));
        }
        await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
        const existing = await client.query<{ id: string }>(
          "SELECT id FROM bank_rule WHERE company_id = $1 FOR UPDATE",
          [companyId],
        );
        const existingIds = new Set(existing.rows.map((r) => r.id));
        if (
          existingIds.size !== orderedRuleIds.length ||
          orderedRuleIds.some((id) => !existingIds.has(id))
        ) {
          throw new BankRuleError("conflict", t("server.bankRuleOrderStale"));
        }
        for (let index = 0; index < orderedRuleIds.length; index += 1) {
          await client.query(
            "UPDATE bank_rule SET position = $3, updated_at = CURRENT_TIMESTAMP WHERE company_id = $1 AND id = $2",
            [companyId, orderedRuleIds[index], index],
          );
        }
        return queryCompanyBankRules(client, companyId);
      });
    },

    /**
     * Atomically records a batch of rule-matched expenses (supporting different categories,
     * VAT rates, and descriptions per row), with sorted row locks, `evidence_hash` validation,
     * period lock enforcement, VAT date eligibility validation, and idempotent retries.
     */
    async applyBankRuleBatch(
      userId: string,
      companyId: string,
      input: ApplyBankRuleBatchInput,
    ): Promise<{ recordedCount: number }> {
      if (!input || typeof input.approvalId !== "string" || !input.approvalId.trim()) {
        throw new BankRuleError("validation", t("server.expenseApprovalRequired"));
      }
      if (
        !Array.isArray(input.items) ||
        !input.items.length ||
        input.items.some(
          (item) =>
            !item ||
            typeof item.transactionId !== "string" ||
            !item.transactionId.trim() ||
            typeof item.evidenceHash !== "string" ||
            !item.evidenceHash.trim() ||
            typeof item.ruleId !== "string" ||
            !item.ruleId.trim() ||
            typeof item.category !== "string" ||
            !item.category.trim() ||
            typeof item.categoryName !== "string" ||
            !item.categoryName.trim() ||
            (item.vatRateId !== undefined && typeof item.vatRateId !== "string"),
        )
      ) {
        throw new BankRuleError("validation", t("server.expenseTransactionsRequired"));
      }

      let items: Array<{
        transactionId: string;
        evidenceHash: string;
        ruleId: string;
        category: string;
        categoryName: string;
        vatRateId: string | undefined;
        expenseDescription: string | null;
      }>;
      try {
        items = input.items
          .map((item) => ({
            transactionId: item.transactionId.trim(),
            evidenceHash: item.evidenceHash.trim(),
            ruleId: item.ruleId.trim(),
            category: item.category.trim(),
            categoryName: item.categoryName.trim(),
            vatRateId: item.vatRateId?.trim() || undefined,
            expenseDescription: validateExpenseDetails({
              category: item.category.trim(),
              expenseDescription: item.expenseDescription,
            }),
          }))
          .sort((a, b) => a.transactionId.localeCompare(b.transactionId));
      } catch (error) {
        if (error instanceof ExpenseStoreError) {
          throw new BankRuleError(error.code, error.message);
        }
        throw error;
      }

      if (new Set(items.map((item) => item.transactionId)).size !== items.length) {
        throw new BankRuleError("validation", t("server.expenseTransactionsRequired"));
      }

      const confirmation = JSON.stringify({ kind: "bank-rule-batch", items });

      try {
        return await scoped(userId, companyId, async (client, role) => {
          if (!hasCompanyPermission(role, "bookkeeping.write")) {
            throw new BankRuleError("validation", t("server.insufficientPermission"));
          }
          const receipt = await client.query(
            `INSERT INTO statement_expense_batch_approval (company_id, approved_by, approval_id, confirmation)
             VALUES ($1, $2, $3, $4::jsonb)
             ON CONFLICT DO NOTHING
             RETURNING approval_id`,
            [companyId, userId, input.approvalId.trim(), confirmation],
          );
          if (!receipt.rowCount) {
            const previous = await client.query<{ matches: boolean }>(
              `SELECT confirmation = $4::jsonb AS matches
               FROM statement_expense_batch_approval
               WHERE company_id = $1 AND approved_by = $2 AND approval_id = $3`,
              [companyId, userId, input.approvalId.trim(), confirmation],
            );
            if (!previous.rows[0]?.matches) {
              throw new BankRuleError("conflict", t("server.expenseApprovalConflict"));
            }
            return { recordedCount: items.length };
          }

          const lockDate = await readCompanyLockDate(client, companyId);
          const companyRes = await client.query<{
            vat_registered: boolean;
            vat_effective_from: string | null;
          }>("SELECT vat_registered, vat_effective_from::text FROM company WHERE id = $1", [
            companyId,
          ]);
          const vatSettings = {
            registered: Boolean(companyRes.rows[0]?.vat_registered),
            effectiveFrom: companyRes.rows[0]?.vat_effective_from ?? null,
          };

          const transactionIds = items.map((item) => item.transactionId);
          const locked = await client.query<ExpenseTransaction & { id: string }>(
            `SELECT id, evidence, evidence_hash, provider
             FROM statement_transaction
             WHERE company_id = $1 AND id = ANY($2::text[])
             ORDER BY id
             FOR UPDATE`,
            [companyId, transactionIds],
          );
          if (locked.rows.length !== items.length) {
            throw new BankRuleError("not-found", t("server.transactionUnavailable"));
          }

          assertDatesAfterLock(
            lockDate,
            locked.rows.map((row) => row.evidence.completedDate),
            (message) => new BankRuleError("conflict", message),
          );

          const existing = await findActiveClassification(client, companyId, transactionIds);
          if (existing) {
            throw new BankRuleError("conflict", t("server.expenseTransactionAlreadyRecorded"));
          }

          // Lock referenced rules in sorted order to verify ownership and snapshot rule names.
          const uniqueRuleIds = [...new Set(items.map((item) => item.ruleId))].sort();
          const ruleRes = await client.query<{ id: string; name: string }>(
            `SELECT id, name
             FROM bank_rule
             WHERE company_id = $1 AND id = ANY($2::text[])
             ORDER BY id
             FOR SHARE`,
            [companyId, uniqueRuleIds],
          );
          if (ruleRes.rows.length !== uniqueRuleIds.length) {
            throw new BankRuleError("conflict", t("server.bankRuleUnavailable"));
          }
          const ruleNameById = new Map(ruleRes.rows.map((r) => [r.id, r.name]));

          // Verify all referenced categories in sorted ID order, then verify every item's snapshot name.
          const uniqueCategoryIds = [...new Set(items.map((item) => item.category))].sort();
          const verifiedCategories = new Map<string, string>();
          for (const catId of uniqueCategoryIds) {
            const firstMatch = items.find((item) => item.category === catId);
            const catName = await activeExpenseCategory(client, companyId, {
              category: catId,
              categoryName: firstMatch?.categoryName ?? "",
            });
            verifiedCategories.set(catId, catName);
          }
          for (const item of items) {
            if (verifiedCategories.get(item.category) !== item.categoryName) {
              throw new BankRuleError("conflict", t("server.expenseCategoryChanged"));
            }
          }

          const evidenceById = new Map(locked.rows.map((row) => [row.id, row]));
          for (const item of items) {
            const row = evidenceById.get(item.transactionId);
            if (!row || row.evidence_hash !== item.evidenceHash) {
              throw new BankRuleError("conflict", t("server.expenseTransactionChanged"));
            }
            if (
              item.vatRateId &&
              !isVatApplicableForDate(vatSettings, row.evidence.completedDate)
            ) {
              throw new BankRuleError("validation", t("server.vatRateInvalid"));
            }
            const categoryName = verifiedCategories.get(item.category) ?? item.categoryName;
            const ruleName = ruleNameById.get(item.ruleId) ?? "";
            await insertExpense(
              client,
              userId,
              companyId,
              {
                transactionId: item.transactionId,
                evidenceHash: item.evidenceHash,
                category: item.category,
                categoryName,
                ...(item.vatRateId ? { vatRateId: item.vatRateId } : {}),
                ...(item.expenseDescription ? { expenseDescription: item.expenseDescription } : {}),
              },
              row,
              item.expenseDescription,
              categoryName,
              {
                ruleId: item.ruleId,
                ruleName,
                autoApproved: false,
              },
              role,
            );
          }

          return { recordedCount: items.length };
        });
      } catch (error) {
        if (error instanceof ExpenseStoreError) {
          throw new BankRuleError(error.code, error.message);
        }
        throw error;
      }
    },
  };
}
