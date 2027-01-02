"use server";

import { t } from "@/i18n";

import type { BillingCustomer, InvoiceTerms } from "@ambial/core/invoices";
import { revalidatePath } from "next/cache";
import type {
  InvoiceActionResult,
  SendInvoiceEmailResult,
} from "@/features/invoices/invoice-actions";
import type { InvoiceEmailDocumentKind } from "@/lib/invoices";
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
