import { t } from "@/i18n/server";
import "server-only";

import { randomUUID } from "node:crypto";
import type { CountryPackRegistry } from "@ambial/core/country";
import { type Money, serializeMoney } from "@ambial/core/money";
import type { PoolClient } from "pg";
import { isBusinessProfile } from "../../lib/business-profile";
import { canRecordVatOn, type CompanyRole } from "../../lib/company-capabilities";
import { countryPackRegistry } from "../../lib/country-packs";
import {
  type ApprovedExpense,
  MAX_EXPENSE_DESCRIPTION_LENGTH,
  type RecordExpenseInput,
} from "../../lib/expenses";
import type { SerializedStatementRow } from "../../lib/statement-import";
import { computeExpenseVat, type ExpenseVatBreakdown, getCountryVatRate } from "../../lib/vat";
import { statementExpenseAmount } from "../imports/expense-amount";

import { StoreError } from "@/server/store-error";

export class ExpenseStoreError extends StoreError {}

export type ExpenseTransaction = {
  evidence: SerializedStatementRow;
  evidence_hash: string;
  provider: string;
};

export function validateExpenseDetails(
  input: Pick<RecordExpenseInput, "category" | "expenseDescription">,
) {
  if (
    input.expenseDescription !== undefined &&
    (typeof input.expenseDescription !== "string" ||
      input.expenseDescription.length > MAX_EXPENSE_DESCRIPTION_LENGTH)
  ) {
    throw new ExpenseStoreError("validation", t("server.expenseDescriptionTooLong"));
  }
  if (typeof input.category !== "string" || !input.category.trim())
    throw new ExpenseStoreError("validation", t("server.expenseCategoryRequired"));
  return input.expenseDescription?.trim() || null;
}

export async function activeExpenseCategory(
  client: PoolClient,
  companyId: string,
  input: Pick<RecordExpenseInput, "category" | "categoryName">,
) {
  const category = await client.query<{ name: string; archived: boolean }>(
    "SELECT name, archived FROM company_expense_category WHERE company_id = $1 AND id = $2 FOR SHARE",
    [companyId, input.category],
  );
  const selectedCategory = category.rows[0];
  if (!selectedCategory || selectedCategory.archived)
    throw new ExpenseStoreError("validation", t("server.expenseCategoryInactive"));
  if (typeof input.categoryName !== "string" || selectedCategory.name !== input.categoryName)
    throw new ExpenseStoreError("conflict", t("server.expenseCategoryChanged"));
  return selectedCategory.name;
}

export async function resolveExpenseVat(
  client: PoolClient,
  companyId: string,
  gross: Money,
  vatRateId: string | undefined,
  expenseDate: string,
  role: CompanyRole,
  registry: CountryPackRegistry = countryPackRegistry,
): Promise<ExpenseVatBreakdown | null> {
  if (vatRateId === undefined) return null;
  if (typeof vatRateId !== "string") {
    throw new ExpenseStoreError("validation", t("server.vatRateInvalid"));
  }
  const trimmed = vatRateId.trim();
  if (!trimmed) return null;
  const companyRow = await client.query<{
    country_code: string | null;
    business_type: string | null;
    vat_registered: boolean;
    vat_effective_from: string | null;
  }>(
    `SELECT country_code, business_type, vat_registered, vat_effective_from::text
     FROM company
     WHERE id = $1
     FOR SHARE`,
    [companyId],
  );
  const company = companyRow.rows[0];
  const candidate =
    company?.country_code && company?.business_type
      ? { countryCode: company.country_code, businessType: company.business_type }
      : null;
  const businessProfile = isBusinessProfile(candidate, registry) ? candidate : null;
  if (
    !company ||
    !canRecordVatOn(
      {
        businessProfile,
        vatSettings: {
          registered: company.vat_registered,
          effectiveFrom: company.vat_effective_from,
        },
      },
      expenseDate,
      role,
      registry,
    )
  ) {
    throw new ExpenseStoreError("validation", t("server.vatRateInvalid"));
  }
  const rate = getCountryVatRate(company.country_code, trimmed, registry);
  if (!rate) {
    throw new ExpenseStoreError("validation", t("server.vatRateInvalid"));
  }
  return computeExpenseVat(gross, rate);
}

export type ExpenseRuleAttribution = {
  ruleId: string;
  ruleName: string;
  autoApproved: boolean;
};

export async function insertExpense(
  client: PoolClient,
  userId: string,
  companyId: string,
  input: RecordExpenseInput,
  row: ExpenseTransaction,
  expenseDescription: string | null,
  categoryName: string,
  ruleAttribution: ExpenseRuleAttribution | undefined,
  role: CompanyRole,
  registry: CountryPackRegistry = countryPackRegistry,
): Promise<ApprovedExpense> {
  const amount = statementExpenseAmount(row.provider, row.evidence);
  if (!amount) throw new ExpenseStoreError("validation", t("server.expensePaymentIneligible"));
  const vat = await resolveExpenseVat(
    client,
    companyId,
    amount,
    input.vatRateId,
    row.evidence.completedDate,
    role,
    registry,
  );
  const serialized = serializeMoney(amount);
  const bankRuleId = ruleAttribution?.ruleId ?? null;
  const bankRuleName = ruleAttribution?.ruleName ?? null;
  const autoApproved = Boolean(ruleAttribution?.autoApproved);
  const previous = await client.query<{ active: boolean; category: string }>(
    "SELECT active, category FROM statement_expense WHERE company_id = $1 AND transaction_id = $2 FOR UPDATE",
    [companyId, input.transactionId],
  );
  if (previous.rows[0]) {
    const latestChange = await client.query<{
      revision: number;
      to_category: string;
      to_category_name: string;
    }>(
      `SELECT revision, to_category, to_category_name FROM statement_expense_category_change
       WHERE company_id = $1 AND transaction_id = $2 ORDER BY revision DESC LIMIT 1`,
      [companyId, input.transactionId],
    );
    const latest = latestChange.rows[0];
    if (latest) {
      await client.query(
        `UPDATE statement_expense
         SET active = true, evidence_hash = $3, category = $4, approved_by = $5,
             approved_at = GREATEST(clock_timestamp(), approved_at + interval '1 microsecond'),
             expense_description = $6, vat_rate_id = $7, net_minor_units = $8, vat_minor_units = $9,
             reverse_charge_vat_minor_units = $10, bank_rule_id = $11, bank_rule_name = $12,
             auto_approved = $13, vat_rate_code = $14, vat_rate_name = $15,
             vat_rate_percentage = $16, vat_treatment = $17, vat_recoverable = $18
         WHERE company_id = $1 AND transaction_id = $2`,
        [
          companyId,
          input.transactionId,
          input.evidenceHash,
          input.category,
          userId,
          expenseDescription,
          vat?.vatRateId ?? null,
          vat?.netMinorUnits ?? null,
          vat?.vatMinorUnits ?? null,
          vat?.reverseChargeVatMinorUnits ?? null,
          bankRuleId,
          bankRuleName,
          autoApproved,
          vat?.vatRateCode ?? null,
          vat?.vatRateName ?? null,
          vat?.vatRatePercentage ?? null,
          vat?.vatTreatment ?? null,
          vat?.vatRecoverable ?? null,
        ],
      );
      if (latest.to_category !== input.category) {
        const approvalId = `reactivate-${randomUUID()}`;
        await client.query(
          `INSERT INTO statement_expense_category_approval (company_id, approved_by, approval_id, confirmation)
           VALUES ($1, $2, $3, $4::jsonb)`,
          [
            companyId,
            userId,
            approvalId,
            JSON.stringify({
              reactivated: true,
              transactionId: input.transactionId,
              category: input.category,
              categoryName,
            }),
          ],
        );
        await client.query(
          `INSERT INTO statement_expense_category_change
             (company_id, transaction_id, revision, from_category, from_category_name,
              to_category, to_category_name, changed_by, approval_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            companyId,
            input.transactionId,
            latest.revision + 1,
            latest.to_category,
            latest.to_category_name,
            input.category,
            categoryName,
            userId,
            approvalId,
          ],
        );
      }
    } else {
      await client.query(
        `UPDATE statement_expense
         SET active = true, evidence_hash = $3, category = $4, approved_by = $5,
             approved_at = GREATEST(clock_timestamp(), approved_at + interval '1 microsecond'),
             expense_description = $6,
             vat_rate_id = $7, net_minor_units = $8, vat_minor_units = $9,
             reverse_charge_vat_minor_units = $10, bank_rule_id = $11, bank_rule_name = $12,
             auto_approved = $13, vat_rate_code = $14, vat_rate_name = $15,
             vat_rate_percentage = $16, vat_treatment = $17, vat_recoverable = $18
         WHERE company_id = $1 AND transaction_id = $2`,
        [
          companyId,
          input.transactionId,
          input.evidenceHash,
          input.category,
          userId,
          expenseDescription,
          vat?.vatRateId ?? null,
          vat?.netMinorUnits ?? null,
          vat?.vatMinorUnits ?? null,
          vat?.reverseChargeVatMinorUnits ?? null,
          bankRuleId,
          bankRuleName,
          autoApproved,
          vat?.vatRateCode ?? null,
          vat?.vatRateName ?? null,
          vat?.vatRatePercentage ?? null,
          vat?.vatTreatment ?? null,
          vat?.vatRecoverable ?? null,
        ],
      );
    }
  } else {
    await client.query(
      `INSERT INTO statement_expense (
         transaction_id, company_id, evidence_hash, category, currency, minor_units,
         expense_date, description, approved_by, expense_description,
         vat_rate_id, net_minor_units, vat_minor_units, reverse_charge_vat_minor_units,
         bank_rule_id, bank_rule_name, auto_approved,
         vat_rate_code, vat_rate_name, vat_rate_percentage, vat_treatment, vat_recoverable
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
      [
        input.transactionId,
        companyId,
        input.evidenceHash,
        input.category,
        serialized.currency,
        serialized.minorUnits,
        row.evidence.completedDate,
        row.evidence.description,
        userId,
        expenseDescription,
        vat?.vatRateId ?? null,
        vat?.netMinorUnits ?? null,
        vat?.vatMinorUnits ?? null,
        vat?.reverseChargeVatMinorUnits ?? null,
        bankRuleId,
        bankRuleName,
        autoApproved,
        vat?.vatRateCode ?? null,
        vat?.vatRateName ?? null,
        vat?.vatRatePercentage ?? null,
        vat?.vatTreatment ?? null,
        vat?.vatRecoverable ?? null,
      ],
    );
  }
  return {
    transactionId: input.transactionId,
    description: row.evidence.description,
    ...(expenseDescription ? { expenseDescription } : {}),
    date: row.evidence.completedDate,
    category: input.category,
    categoryName,
    amount: serialized,
    ...(vat ? { vatRateId: vat.vatRateId } : {}),
  };
}
