import { notFound, redirect } from "next/navigation";
import { CategoryStoreError, loadCategories } from "@/server/categories";
import { listTransactions, StatementImportError } from "@/server/imports/statements";
import { listPersonalExpenses, PersonalExpenseError } from "@/server/personal-expenses";
import { listReceipts, ReceiptError } from "@/server/receipts";
import { getUser } from "@/server/session";

export async function loadTransactionWorkspace(companyId: string) {
  const user = await getUser();
  if (!user) redirect("/app/login");
  try {
    const [transactions, catalog, receipts, personalExpenses] = await Promise.all([
      listTransactions(user.id, companyId),
      loadCategories(user.id, companyId),
      listReceipts(user.id, companyId),
      listPersonalExpenses(user.id, companyId),
    ]);
    const categories = catalog.items
      .filter((category) => !category.archived)
      .map(({ id, name }) => ({ id, name }));
    return { transactions, categories, receipts, personalExpenses };
  } catch (error) {
    if (
      (error instanceof CategoryStoreError ||
        error instanceof StatementImportError ||
        error instanceof PersonalExpenseError ||
        error instanceof ReceiptError) &&
      error.code === "not-found"
    )
      notFound();
    throw error;
  }
}
