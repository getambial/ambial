"use server";

import { revalidatePath } from "next/cache";
import { t } from "@/i18n";
import { t as tServer } from "@/i18n/server";
import {
  MAX_STRIPE_CSV_BYTES,
  type StripePayoutImportResult,
  type StripePayoutPreview,
} from "@/lib/stripe-payouts";
import { getUser } from "@/server/session";
import {
  confirmStripePayouts,
  previewStripePayouts,
  StripePayoutError,
} from "@/server/stripe-payouts";

export type StripeActionResult<T> = { data: T } | { error: string };

async function readCsv(form: FormData): Promise<string> {
  const file = form.get("file");
  if (!(file instanceof File))
    throw new StripePayoutError("validation", t("banking.stripePayoutCsvInvalid"));
  if (!file.name.toLowerCase().endsWith(".csv") || file.size > MAX_STRIPE_CSV_BYTES) {
    throw new StripePayoutError("validation", t("banking.stripePayoutCsvInvalid"));
  }
  return file.text();
}

export async function previewStripePayoutsAction(
  companyId: string,
  form: FormData,
): Promise<StripeActionResult<StripePayoutPreview>> {
  const user = await getUser();
  if (!user) return { error: t("banking.yourSessionHasEndedSignInAgainBefore") };
  try {
    const csv = await readCsv(form);
    return { data: await previewStripePayouts(user.id, companyId, csv) };
  } catch (error) {
    return {
      error:
        error instanceof StripePayoutError ? error.message : tServer("server.stripeCsvMalformed"),
    };
  }
}

export async function confirmStripePayoutsAction(
  companyId: string,
  form: FormData,
  fileHash: string,
): Promise<StripeActionResult<StripePayoutImportResult>> {
  const user = await getUser();
  if (!user) return { error: t("banking.yourSessionHasEndedSignInAgainBefore") };
  try {
    const csv = await readCsv(form);
    const result = await confirmStripePayouts(user.id, companyId, csv, fileHash);
    const base = `/app/companies/${companyId}`;
    revalidatePath(`${base}/bank-accounts`);
    revalidatePath(`${base}/transactions`);
    return { data: result };
  } catch (error) {
    return {
      error:
        error instanceof StripePayoutError ? error.message : tServer("server.stripeCsvMalformed"),
    };
  }
}
