"use server";

import { revalidatePath } from "next/cache";
import type { StatementActionResult } from "@/features/bank-accounts/statement-import";
import { t } from "@/i18n";
import {
  type CsvColumnMapping,
  type CsvDelimiter,
  MAX_STATEMENT_BYTES,
} from "@/lib/statement-import";
import {
  confirmCsvStatement,
  confirmStatement,
  inspectStatementCsv,
  previewCsvStatement,
  previewStatement,
  StatementImportError,
} from "@/server/imports/statements";
import { getUser } from "@/server/session";

async function run<T>(
  form: FormData,
  operation: (userId: string, input: string) => Promise<T>,
): Promise<StatementActionResult<T>> {
  const user = await getUser();
  if (!user) return { error: t("banking.yourSessionHasEndedSignInAgainBefore") };
  const file = form.get("file");
  if (
    !(file instanceof File) ||
    !file.name.toLowerCase().endsWith(".csv") ||
    file.size === 0 ||
    file.size > MAX_STATEMENT_BYTES
  )
    return { error: t("banking.chooseARevolutBusinessCsvFileSmallerThan") };
  try {
    const input = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
    return { data: await operation(user.id, input) };
  } catch (error) {
    if (error instanceof StatementImportError) return { error: error.message };
    return {
      error: t("banking.theStatementCouldNotBeImportedCheckThat"),
    };
  }
}

function revalidateImported(companyId: string) {
  const base = `/app/companies/${companyId}`;
  revalidatePath(`${base}/transactions`);
  revalidatePath(`${base}/documents`);
  revalidatePath(`${base}/bank-accounts`);
  revalidatePath(base);
  revalidatePath(`${base}/reports`);
  revalidatePath(`${base}/reports/profit-and-loss`);
  revalidatePath(`${base}/reports/balance-sheet`);
  revalidatePath(`${base}/reports/vat-return`);
  revalidatePath(`${base}/reports/director-loans`);
  revalidatePath(`${base}/reports/bank-statements`);
}

export async function inspectStatementCsvAction(companyId: string, form: FormData) {
  const rawDelimiter = form.get("delimiter");
  const delimiter =
    typeof rawDelimiter === "string" && rawDelimiter.length > 0
      ? (rawDelimiter as CsvDelimiter)
      : undefined;
  return run(form, (userId, input) => inspectStatementCsv(userId, companyId, input, delimiter));
}

export async function previewStatementAction(companyId: string, form: FormData) {
  return run(form, (userId, input) => previewStatement(userId, companyId, input));
}

export async function confirmStatementAction(companyId: string, form: FormData, fileHash: string) {
  return run(form, async (userId, input) => {
    const result = await confirmStatement(userId, companyId, input, fileHash);
    revalidateImported(companyId);
    return result;
  });
}

export async function previewCsvStatementAction(
  companyId: string,
  form: FormData,
  mapping: CsvColumnMapping,
) {
  return run(form, (userId, input) => previewCsvStatement(userId, companyId, input, mapping));
}

export async function confirmCsvStatementAction(
  companyId: string,
  form: FormData,
  mapping: CsvColumnMapping,
  fileHash: string,
) {
  return run(form, async (userId, input) => {
    const result = await confirmCsvStatement(userId, companyId, input, mapping, fileHash);
    revalidateImported(companyId);
    return result;
  });
}
