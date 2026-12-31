import { randomUUID } from "node:crypto";
import { type Currency, deserializeMoney } from "@ambial/core/money";
import type { PoolClient } from "pg";
import { t } from "@/i18n/server";
import type { ReversePersonalExpenseInput } from "../../lib/personal-expenses";
import { lockLoanAccount } from "../director-loans/account";
import { assertDatesAfterLock, readCompanyLockDate } from "../period-locks/store";
import { PersonalExpenseError } from "./error";

export async function reversePersonalExpense(
  client: PoolClient,
  userId: string,
  companyId: string,
  input: ReversePersonalExpenseInput,
): Promise<void> {
  if (!input || typeof input.expenseId !== "string" || !input.expenseId.trim())
    throw new PersonalExpenseError("not-found", t("personalStore.unavailable"));
  if (typeof input.reason !== "string" || !input.reason.trim() || input.reason.trim().length > 1000)
    throw new PersonalExpenseError("validation", t("personalStore.reversalReasonRequired"));
  const reason = input.reason.trim();
  let amount: ReturnType<typeof deserializeMoney>;
  try {
    amount = deserializeMoney(input.amount);
    if (amount.minorUnits <= 0n) throw new Error("Nonpositive amount");
  } catch {
    throw new PersonalExpenseError("validation", t("personalStore.amountInvalid"));
  }
  // Acquire company FOR SHARE before advisory("director-loan") and child rows FOR UPDATE.
  const lockDate = await readCompanyLockDate(client, companyId);
  const expense = await client.query<{
    party_id: string;
    currency: Currency;
    minor_units: string;
    expense_date: string;
  }>(
    "SELECT party_id, currency, minor_units::text, expense_date::text FROM personal_expense WHERE company_id = $1 AND id = $2",
    [companyId, input.expenseId],
  );
  const saved = expense.rows[0];
  if (!saved) throw new PersonalExpenseError("not-found", t("personalStore.unavailable"));
  if (saved.currency !== amount.currency || saved.minor_units !== amount.minorUnits.toString())
    throw new PersonalExpenseError("conflict", t("personalStore.reversalAmountChanged"));
  await lockLoanAccount(client, companyId, saved.party_id, saved.currency);
  await client.query(
    "SELECT id FROM personal_expense WHERE company_id = $1 AND id = $2 FOR UPDATE",
    [companyId, input.expenseId],
  );
  const previous = await client.query<{ reason: string; reversed_by: string }>(
    "SELECT reason, reversed_by FROM personal_expense_reversal WHERE company_id = $1 AND expense_id = $2",
    [companyId, input.expenseId],
  );
  if (previous.rows[0]) {
    if (previous.rows[0].reason === reason && previous.rows[0].reversed_by === userId) return;
    throw new PersonalExpenseError("conflict", t("personalStore.alreadyReversed"));
  }
  assertDatesAfterLock(
    lockDate,
    saved.expense_date,
    (message) => new PersonalExpenseError("conflict", message),
  );
  await client.query(
    "INSERT INTO personal_expense_reversal (company_id, expense_id, reason, reversed_by) VALUES ($1,$2,$3,$4)",
    [companyId, input.expenseId, reason, userId],
  );
  const receipts = await client.query<{ id: string }>(
    "SELECT id FROM receipt WHERE company_id = $1 AND personal_expense_id = $2 ORDER BY id FOR UPDATE",
    [companyId, input.expenseId],
  );
  for (const receipt of receipts.rows) {
    await client.query(
      "INSERT INTO receipt_link_event (id, receipt_id, changed_by, previous_personal_expense_id) VALUES ($1,$2,$3,$4)",
      [randomUUID(), receipt.id, userId, input.expenseId],
    );
  }
  await client.query(
    "UPDATE receipt SET personal_expense_id = NULL WHERE company_id = $1 AND personal_expense_id = $2",
    [companyId, input.expenseId],
  );
}
