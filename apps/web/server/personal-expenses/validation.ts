import { createHash } from "node:crypto";
import { deserializeMoney, serializeMoney } from "@ambial/core/money";
import { t } from "@/i18n/server";
import type { RecordPersonalExpenseInput } from "../../lib/personal-expenses";
import { normalizeIdempotencyKey } from "../idempotency-key";
import { PersonalExpenseError } from "./error";

export function personalExpenseDetails(input: RecordPersonalExpenseInput) {
  const approvalId = normalizeIdempotencyKey(input?.approvalId, 128);
  if (!approvalId)
    throw new PersonalExpenseError("validation", t("personalStore.approvalRequired"));
  if (
    typeof input.supplier !== "string" ||
    !input.supplier.trim() ||
    input.supplier.trim().length > 200
  )
    throw new PersonalExpenseError("validation", t("personalStore.supplierRequired"));
  if (
    typeof input.purpose !== "string" ||
    !input.purpose.trim() ||
    input.purpose.trim().length > 1000
  )
    throw new PersonalExpenseError("validation", t("personalStore.purposeRequired"));
  const date =
    typeof input.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(input.date)
      ? new Date(`${input.date}T00:00:00Z`)
      : new Date(Number.NaN);
  if (
    !Number.isFinite(date.getTime()) ||
    date.toISOString().slice(0, 10) !== input.date ||
    input.date.startsWith("0000") ||
    input.date > new Date().toISOString().slice(0, 10)
  )
    throw new PersonalExpenseError("validation", t("personalStore.dateInvalid"));
  if (
    typeof input.category !== "string" ||
    !input.category.trim() ||
    typeof input.categoryName !== "string" ||
    !input.categoryName.trim()
  )
    throw new PersonalExpenseError("validation", t("personalStore.categoryRequired"));
  if (
    input.receiptId !== null &&
    (typeof input.receiptId !== "string" || !input.receiptId.trim() || input.receiptId.length > 128)
  )
    throw new PersonalExpenseError("validation", t("personalStore.receiptInvalid"));
  let amount: ReturnType<typeof deserializeMoney>;
  try {
    amount = deserializeMoney(input.amount);
    if (amount.minorUnits <= 0n) throw new Error("Nonpositive amount");
  } catch {
    throw new PersonalExpenseError("validation", t("personalStore.amountInvalid"));
  }
  const vatRateId =
    input.vatRateId === undefined
      ? undefined
      : typeof input.vatRateId === "string"
        ? input.vatRateId.trim() || undefined
        : (() => {
            throw new PersonalExpenseError("validation", t("server.vatRateInvalid"));
          })();
  const partyId =
    input.partyId === undefined
      ? undefined
      : typeof input.partyId === "string" && input.partyId.trim()
        ? input.partyId.trim()
        : (() => {
            throw new PersonalExpenseError("validation", t("server.partyUnavailable"));
          })();
  const details = {
    supplier: input.supplier.trim(),
    date: input.date,
    amount: serializeMoney(amount),
    category: input.category,
    categoryName: input.categoryName,
    purpose: input.purpose.trim(),
    receiptId: input.receiptId,
    ...(vatRateId ? { vatRateId } : {}),
    ...(partyId ? { partyId } : {}),
  };
  const hash = createHash("sha256").update(JSON.stringify(details)).digest("hex");
  return { approvalId, details, hash };
}
