import "server-only";

import { randomUUID } from "node:crypto";
import type { CountryPackRegistry } from "@ambial/core/country";
import { type Currency, deserializeMoney } from "@ambial/core/money";
import type { Pool } from "pg";
import { t } from "@/i18n/server";
import { countryPackRegistry } from "../../lib/country-packs";
import type {
  PersonalExpense,
  RecordPersonalExpenseInput,
  ReversePersonalExpenseInput,
} from "../../lib/personal-expenses";
import { companyReadOnly, companyWrite } from "../company-transaction";
import { lockLoanAccount, requireLoanBusinessProfile } from "../director-loans/account";
import { DirectorLoanError } from "../director-loans/error";
import { ECMA_TRIM_CHARS } from "../idempotency-key";
import { activeExpenseCategory, ExpenseStoreError, resolveExpenseVat } from "../expenses/approval";
import { PartyStoreError, resolveCompanyParty } from "../parties/store";
import { assertDatesAfterLock, readCompanyLockDate } from "../period-locks/store";
import { PersonalExpenseError } from "./error";
import { reversePersonalExpense } from "./reversal";
import { personalExpenseDetails } from "./validation";

type ExpenseRow = {
  id: string;
  party_id: string;
  supplier: string;
  expense_date: string;
  currency: Currency;
  minor_units: string;
  category: string;
  category_name: string;
  purpose: string;
  approval_hash: string;
  paid_by_name: string;
  vat_rate_id: string | null;
  reversal_reason: string | null;
  reversed_at: Date | null;
  reversed_by_name: string | null;
};

const columns =
  "p.id, p.party_id, p.supplier, p.expense_date::text, p.currency, p.minor_units::text, p.category, c.name AS category_name, p.purpose, p.approval_hash, cp.display_name AS paid_by_name, p.vat_rate_id, r.reason AS reversal_reason, r.reversed_at, ru.name AS reversed_by_name";
const joins =
  'JOIN company_party cp ON cp.company_id = p.company_id AND cp.id = p.party_id JOIN company_expense_category c ON c.company_id = p.company_id AND c.id = p.category LEFT JOIN personal_expense_reversal r ON r.company_id = p.company_id AND r.expense_id = p.id LEFT JOIN "user" ru ON ru.id = r.reversed_by';

function expense(row: ExpenseRow): PersonalExpense {
  return {
    ...(row.reversal_reason && row.reversed_at
      ? {
          reversal: {
            reason: row.reversal_reason,
            reversedAt: row.reversed_at.toISOString(),
            reversedByName: row.reversed_by_name ?? "",
          },
        }
      : {}),
    paidByName: row.paid_by_name,
    partyId: row.party_id,
    id: row.id,
    supplier: row.supplier,
    date: row.expense_date,
    amount: { currency: row.currency, minorUnits: row.minor_units },
    category: row.category,
    categoryName: row.category_name,
    purpose: row.purpose,
    ...(row.vat_rate_id ? { vatRateId: row.vat_rate_id } : {}),
  };
}

export function personalExpenseStore(
  database: Pool,
  registry: CountryPackRegistry = countryPackRegistry,
) {
  const unavailable = () => new PersonalExpenseError("not-found", t("personalStore.unavailable"));
  const forbidden = () =>
    new PersonalExpenseError("validation", t("server.insufficientPermission"));
  const translateError = (error: unknown) =>
    error instanceof DirectorLoanError ||
    error instanceof ExpenseStoreError ||
    error instanceof PartyStoreError
      ? new PersonalExpenseError(error.code, error.message)
      : error;
  const readOnly = companyReadOnly(database, unavailable, translateError);
  const write = companyWrite(database, unavailable, forbidden, translateError);

  return {
    async listPersonalExpenses(userId: string, companyId: string): Promise<PersonalExpense[]> {
      return readOnly(userId, companyId, async (client) => {
        const result = await client.query<ExpenseRow>(
          `SELECT ${columns} FROM personal_expense p ${joins} WHERE p.company_id = $1 ORDER BY p.expense_date DESC, p.created_at DESC, p.id`,
          [companyId],
        );
        return result.rows.map(expense);
      });
    },
    async recordPersonalExpense(
      userId: string,
      companyId: string,
      input: RecordPersonalExpenseInput,
    ): Promise<PersonalExpense> {
      return write(userId, companyId, "bookkeeping.write", async (client, role) => {
        const { approvalId: rawApprovalId, details, hash } = personalExpenseDetails(input);
        const canonicalApprovalId = rawApprovalId.trim();
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
          JSON.stringify(["personal-expense", companyId, userId, canonicalApprovalId]),
        ]);
        const lockDate = await readCompanyLockDate(client, companyId);
        const previous = await client.query<ExpenseRow & { approval_id: string }>(
          `SELECT ${columns}, p.approval_id
           FROM personal_expense p ${joins}
           WHERE p.company_id = $1 AND p.recorded_by = $2
             AND (p.approval_id = $3 OR btrim(p.approval_id, $5) = $4)`,
          [companyId, userId, rawApprovalId, canonicalApprovalId, ECMA_TRIM_CHARS],
        );
        const exact = previous.rows.find((row) => row.approval_id === rawApprovalId);
        const matched = exact ?? (previous.rows.length === 1 ? previous.rows[0] : undefined);
        if (!exact && previous.rows.length > 1) {
          throw new PersonalExpenseError("conflict", t("personalStore.approvalChanged"));
        }
        if (matched) {
          if (
            matched.approval_hash !== hash ||
            (details.partyId !== undefined && matched.party_id !== details.partyId)
          )
            throw new PersonalExpenseError("conflict", t("personalStore.approvalChanged"));
          return expense(matched);
        }
        assertDatesAfterLock(
          lockDate,
          details.date,
          (message) => new PersonalExpenseError("conflict", message),
        );
        await requireLoanBusinessProfile(client, companyId, registry);
        const party = await resolveCompanyParty(client, companyId, userId, input.partyId);
        const categoryName = await activeExpenseCategory(client, companyId, details);
        await lockLoanAccount(client, companyId, party.id, details.amount.currency);
        if (details.receiptId !== null) {
          const receipt = await client.query<{
            transaction_id: string | null;
            personal_expense_id: string | null;
          }>(
            "SELECT transaction_id, personal_expense_id FROM receipt WHERE company_id = $1 AND id = $2 FOR UPDATE",
            [companyId, details.receiptId],
          );
          const row = receipt.rows[0];
          if (!row) throw new PersonalExpenseError("validation", t("personalStore.receiptInvalid"));
          if (row.transaction_id || row.personal_expense_id)
            throw new PersonalExpenseError("conflict", t("personalStore.receiptUsed"));
        }
        const vat = await resolveExpenseVat(
          client,
          companyId,
          deserializeMoney(details.amount),
          details.vatRateId,
          details.date,
          role,
          registry,
        );
        const id = randomUUID();
        await client.query(
          `INSERT INTO personal_expense (
             id, company_id, paid_by, party_id, recorded_by, approval_id, approval_hash,
             supplier, expense_date, currency, minor_units, category, purpose,
             vat_rate_id, net_minor_units, vat_minor_units, reverse_charge_vat_minor_units,
             vat_rate_code, vat_rate_name, vat_rate_percentage, vat_treatment, vat_recoverable
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::date,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
          [
            id,
            companyId,
            party.linkedUserId,
            party.id,
            userId,
            canonicalApprovalId,
            hash,
            details.supplier,
            details.date,
            details.amount.currency,
            details.amount.minorUnits,
            details.category,
            details.purpose,
            vat?.vatRateId ?? null,
            vat?.netMinorUnits ?? null,
            vat?.vatMinorUnits ?? null,
            vat?.reverseChargeVatMinorUnits ?? null,
            vat?.vatRateCode ?? null,
            vat?.vatRateName ?? null,
            vat?.vatRatePercentage ?? null,
            vat?.vatTreatment ?? null,
            vat?.vatRecoverable ?? null,
          ],
        );
        if (details.receiptId !== null) {
          await client.query(
            "UPDATE receipt SET personal_expense_id = $3 WHERE company_id = $1 AND id = $2",
            [companyId, details.receiptId, id],
          );
          await client.query(
            "INSERT INTO receipt_link_event (id, receipt_id, changed_by, personal_expense_id) VALUES ($1,$2,$3,$4)",
            [randomUUID(), details.receiptId, userId, id],
          );
        }
        return {
          paidByName: party.displayName,
          partyId: party.id,
          id,
          supplier: details.supplier,
          date: details.date,
          amount: details.amount,
          category: details.category,
          categoryName,
          purpose: details.purpose,
          ...(vat ? { vatRateId: vat.vatRateId } : {}),
        };
      });
    },
    async reversePersonalExpense(
      userId: string,
      companyId: string,
      input: ReversePersonalExpenseInput,
    ): Promise<void> {
      return write(userId, companyId, "bookkeeping.write", (client) =>
        reversePersonalExpense(client, userId, companyId, input),
      );
    },
  };
}
