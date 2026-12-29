import "server-only";
import { notFound, redirect } from "next/navigation";
import { DirectorLoanError } from "@/server/director-loans";
import { ExpenseStoreError } from "@/server/expenses";
import { StatementImportError } from "@/server/imports/statements";
import { InvoiceStoreError } from "@/server/invoices";
import { getUser } from "@/server/session";

export async function reportUser() {
  const user = await getUser();
  if (!user) redirect("/app/login");
  return user.id;
}

export function reportError(error: unknown): never {
  if (
    (error instanceof DirectorLoanError ||
      error instanceof ExpenseStoreError ||
      error instanceof InvoiceStoreError ||
      error instanceof StatementImportError) &&
    error.code === "not-found"
  )
    notFound();
  throw error;
}
