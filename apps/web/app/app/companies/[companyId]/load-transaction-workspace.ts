import type { FxRateInput } from "@ambial/core/fx";
import { notFound, redirect } from "next/navigation";
import { BankRuleError, listBankRules } from "@/server/bank-rules";
import { CategoryStoreError, loadCategories } from "@/server/categories";
import { getDatabase } from "@/server/database";
import { listTransactions, StatementImportError } from "@/server/imports/statements";
import { listPersonalExpenses, PersonalExpenseError } from "@/server/personal-expenses";
import { listReceiptMatchDismissals, listReceipts, ReceiptError } from "@/server/receipts";
import { loadCachedFxObservations } from "@/server/reporting/fx";
import { getUser } from "@/server/session";
import { listCompanyWallets, WalletStoreError } from "@/server/wallets";

function shiftIsoDate(isoDate: string, days: number): string {
  const ms = Date.parse(`${isoDate}T00:00:00Z`);
  if (!Number.isFinite(ms)) return isoDate;
  return new Date(ms + days * 86_400_000).toISOString().slice(0, 10);
}

export async function loadTransactionWorkspace(companyId: string) {
  const user = await getUser();
  if (!user) redirect("/app/login");
  try {
    const [
      transactions,
      companyWallets,
      catalog,
      receipts,
      personalExpenses,
      dismissals,
      bankRules,
    ] = await Promise.all([
      listTransactions(user.id, companyId),
      listCompanyWallets(user.id, companyId),
      loadCategories(user.id, companyId),
      listReceipts(user.id, companyId),
      listPersonalExpenses(user.id, companyId),
      listReceiptMatchDismissals(user.id, companyId),
      listBankRules(user.id, companyId),
    ]);
    const categories = catalog.items
      .filter((category) => !category.archived)
      .map(({ id, name }) => ({ id, name }));

    // Only read cached FX rates when there are unmatched foreign-currency receipts,
    // bounded to the unmatched foreign receipts' date span (plus settlement/staleness padding).
    let fxRates: FxRateInput[] = [];
    const txCurrencies = new Set<string>(transactions.map((tx) => tx.amount.currency));
    const foreignReceiptDates: string[] = [];
    let hasCrossCurrencyCandidate = false;
    let hasUndatedForeignReceipt = false;

    for (const item of receipts) {
      if (item.transactionId || item.personalExpenseId || !item.extracted?.total) continue;
      const currency = item.extracted.total.currency;
      if (txCurrencies.size > 0 && (txCurrencies.size > 1 || !txCurrencies.has(currency))) {
        hasCrossCurrencyCandidate = true;
        if (item.extracted.date) foreignReceiptDates.push(item.extracted.date);
        else hasUndatedForeignReceipt = true;
      }
    }

    const firstTx = transactions[0];
    if (hasCrossCurrencyCandidate && firstTx) {
      let minDate = firstTx.completedDate;
      let maxDate = firstTx.completedDate;
      if (!hasUndatedForeignReceipt && foreignReceiptDates.length > 0) {
        minDate = foreignReceiptDates[0] ?? firstTx.completedDate;
        maxDate = foreignReceiptDates[0] ?? firstTx.completedDate;
        for (const date of foreignReceiptDates) {
          if (date < minDate) minDate = date;
          if (date > maxDate) maxDate = date;
        }
      } else {
        for (const tx of transactions) {
          if (tx.completedDate < minDate) minDate = tx.completedDate;
          if (tx.completedDate > maxDate) maxDate = tx.completedDate;
        }
      }
      fxRates = await loadCachedFxObservations(
        getDatabase(),
        shiftIsoDate(minDate, -10),
        shiftIsoDate(maxDate, 10),
      );
    }

    return {
      transactions,
      companyWallets,
      categories,
      receipts,
      personalExpenses,
      dismissals,
      fxRates,
      bankRules,
    };
  } catch (error) {
    if (
      (error instanceof BankRuleError ||
        error instanceof CategoryStoreError ||
        error instanceof StatementImportError ||
        error instanceof PersonalExpenseError ||
        error instanceof ReceiptError ||
        error instanceof WalletStoreError) &&
      error.code === "not-found"
    )
      notFound();
    throw error;
  }
}
