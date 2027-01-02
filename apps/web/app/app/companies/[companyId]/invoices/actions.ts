"use server";

import { t } from "@/i18n";

import type { BillingCustomer, InvoiceTerms } from "@ambial/core/invoices";
import { revalidatePath } from "next/cache";
import type {
  InvoiceActionResult,
  RunDueRecurringActionResult,
  RunRecurringScheduleActionResult,
  SendInvoiceEmailResult,
} from "@/features/invoices/invoice-actions";
import type { InvoiceEmailDocumentKind } from "@/lib/invoices";
import type { RecurringScheduleInput } from "@/lib/recurring-invoices";
import { InvoiceEmailError, sendInvoiceDocumentEmail } from "@/server/email";
import { InvoiceStoreError } from "@/server/invoice-store";
import {
  createDraft,
  issue,
  issueCreditNote,
  saveCustomer,
  saveDraft,
  voidInvoice,
} from "@/server/invoices";
import {
  createRecurringSchedule,
  deleteRecurringSchedule,
  listRecurringSchedules,
  RecurringInvoiceError,
  runDueRecurringSchedules,
  runRecurringSchedule,
  setRecurringScheduleStatus,
  updateRecurringSchedule,
} from "@/server/recurring-invoices";
import { getUser } from "@/server/session";

async function run<T>(operation: (userId: string) => Promise<T>): Promise<InvoiceActionResult<T>> {
  const user = await getUser();
  if (!user) return { error: t("invoices.sessionEnded") };
  try {
    return { data: await operation(user.id) };
  } catch (error) {
    if (error instanceof InvoiceStoreError)
      return { error: error.message, conflict: error.code === "conflict" };
    return { error: t("invoices.saveFailed") };
  }
}

export async function saveDraftAction(
  companyId: string,
  id: string | null,
  version: number | null,
  terms: InvoiceTerms,
) {
  return run(async (userId) => {
    const record =
      id && version !== null
        ? await saveDraft(userId, companyId, id, version, terms)
        : await createDraft(userId, companyId, terms, id ?? undefined);
    revalidatePath(`/app/companies/${companyId}/invoices`);
    return record;
  });
}
export async function issueInvoiceAction(
  companyId: string,
  id: string,
  version: number,
  terms: InvoiceTerms,
) {
  return run(async (userId) => {
    const record = await issue(userId, companyId, id, version, terms);
    revalidatePath(`/app/companies/${companyId}/invoices`);
    revalidatePath(`/app/companies/${companyId}`);
    revalidatePath(`/app/companies/${companyId}/reports`);
    return record;
  });
}
export async function saveCustomerAction(companyId: string, customer: BillingCustomer) {
  return run((userId) => saveCustomer(userId, companyId, customer));
}
export async function voidInvoiceAction(
  companyId: string,
  id: string,
  version: number,
  reason: string,
) {
  return run(async (userId) => {
    const record = await voidInvoice(userId, companyId, id, version, reason);
    revalidatePath(`/app/companies/${companyId}/invoices`);
    revalidatePath(`/app/companies/${companyId}`);
    revalidatePath(`/app/companies/${companyId}/reports`);
    revalidatePath(`/app/companies/${companyId}/reports/profit-and-loss`);
    revalidatePath(`/app/companies/${companyId}/reports/balance-sheet`);
    revalidatePath(`/app/companies/${companyId}/reports/vat-return`);
    return record;
  });
}
export async function issueCreditNoteAction(
  companyId: string,
  id: string,
  version: number,
  input: { issueDate: string; reason: string },
) {
  return run(async (userId) => {
    const record = await issueCreditNote(userId, companyId, id, version, input);
    revalidatePath(`/app/companies/${companyId}/invoices`);
    revalidatePath(`/app/companies/${companyId}`);
    revalidatePath(`/app/companies/${companyId}/reports`);
    revalidatePath(`/app/companies/${companyId}/reports/profit-and-loss`);
    revalidatePath(`/app/companies/${companyId}/reports/balance-sheet`);
    revalidatePath(`/app/companies/${companyId}/reports/vat-return`);
    return record;
  });
}

export async function sendInvoiceEmailAction(
  companyId: string,
  input: {
    invoiceId: string;
    documentKind: InvoiceEmailDocumentKind;
    recipientEmail: string;
    note?: string;
  },
): Promise<SendInvoiceEmailResult> {
  const user = await getUser();
  if (!user) return { error: t("invoices.sessionEnded") };
  try {
    const outcome = await sendInvoiceDocumentEmail(user.id, companyId, input);
    revalidatePath(`/app/companies/${companyId}/invoices`);
    if (outcome.error) {
      return { error: outcome.error, delivery: outcome.delivery };
    }
    return { data: outcome.delivery };
  } catch (error) {
    if (error instanceof InvoiceEmailError) {
      return { error: error.message };
    }
    return { error: t("invoices.emailSendFailed") };
  }
}

async function runRecurringOp<T>(
  operation: (userId: string) => Promise<T>,
): Promise<InvoiceActionResult<T>> {
  const user = await getUser();
  if (!user) return { error: t("invoices.sessionEnded") };
  try {
    return { data: await operation(user.id) };
  } catch (error) {
    if (error instanceof RecurringInvoiceError) {
      return { error: error.message, conflict: error.code === "conflict" };
    }
    return { error: t("invoices.recurringSaveFailed") };
  }
}

function revalidateInvoiceViews(companyId: string) {
  revalidatePath(`/app/companies/${companyId}/invoices`);
  revalidatePath(`/app/companies/${companyId}`);
  revalidatePath(`/app/companies/${companyId}/reports`);
  revalidatePath(`/app/companies/${companyId}/reports/profit-and-loss`);
  revalidatePath(`/app/companies/${companyId}/reports/balance-sheet`);
  revalidatePath(`/app/companies/${companyId}/reports/vat-return`);
}

export async function createRecurringAction(companyId: string, input: RecurringScheduleInput) {
  return runRecurringOp(async (userId) => {
    const schedule = await createRecurringSchedule(userId, companyId, input);
    revalidatePath(`/app/companies/${companyId}/invoices`);
    return schedule;
  });
}

export async function updateRecurringAction(
  companyId: string,
  scheduleId: string,
  input: RecurringScheduleInput,
) {
  return runRecurringOp(async (userId) => {
    const schedule = await updateRecurringSchedule(userId, companyId, scheduleId, input);
    revalidatePath(`/app/companies/${companyId}/invoices`);
    return schedule;
  });
}

export async function setRecurringStatusAction(
  companyId: string,
  scheduleId: string,
  status: "active" | "paused",
) {
  return runRecurringOp(async (userId) => {
    const schedule = await setRecurringScheduleStatus(userId, companyId, scheduleId, status);
    revalidatePath(`/app/companies/${companyId}/invoices`);
    return schedule;
  });
}

export async function deleteRecurringAction(companyId: string, scheduleId: string) {
  return runRecurringOp(async (userId) => {
    await deleteRecurringSchedule(userId, companyId, scheduleId);
    revalidatePath(`/app/companies/${companyId}/invoices`);
    return { deleted: true as const };
  });
}

export async function runRecurringAction(
  companyId: string,
  scheduleId: string,
): Promise<InvoiceActionResult<RunRecurringScheduleActionResult>> {
  return runRecurringOp(async (userId) => {
    const outcome = await runRecurringSchedule(userId, companyId, scheduleId);
    revalidateInvoiceViews(companyId);
    if (outcome.skipped) {
      throw new RecurringInvoiceError("validation", t("invoices.recurringNotDue"));
    }
    return {
      schedule: outcome.schedule,
      invoiceId: outcome.invoiceId,
      invoiceNumber: outcome.invoiceNumber,
      status: outcome.run.status,
      ...(outcome.emailError ? { emailError: outcome.emailError } : {}),
    };
  });
}

export async function runDueRecurringAction(
  companyId: string,
): Promise<InvoiceActionResult<RunDueRecurringActionResult>> {
  return runRecurringOp(async (userId) => {
    const summary = await runDueRecurringSchedules(userId, companyId);
    const schedules = await listRecurringSchedules(userId, companyId);
    revalidateInvoiceViews(companyId);
    return {
      processed: summary.processed,
      createdDrafts: summary.createdDrafts,
      issued: summary.issued,
      emailed: summary.emailed,
      emailFailed: summary.emailFailed,
      failed: summary.failed,
      schedules,
    };
  });
}
