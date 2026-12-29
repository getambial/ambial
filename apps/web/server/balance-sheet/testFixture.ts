import { randomUUID } from "node:crypto";
import type { Currency } from "@ambial/core/money";
import { categoryStore } from "../categories/store";
import { repaymentTestFixture } from "../director-loans/repaymentTestFixture";
import { invoiceStore } from "../invoice-store";
import { paymentStore } from "../payments/store";
import { personalExpenseStore } from "../personal-expenses/store";
import { balanceSheetStore } from "./store";

export function balanceSheetTestFixture() {
  const fixture = repaymentTestFixture();
  const { database, user, statements } = fixture;
  const store = balanceSheetStore(database);
  const personal = personalExpenseStore(database);
  const invoices = invoiceStore(database);
  const payments = paymentStore(database);
  async function movements(
    companyId: string,
    rows: {
      amount: string;
      balance: string;
      date: string;
      type?: string;
      currency?: Currency;
      account?: string;
      originalCurrency?: Currency;
      fee?: string;
      exchangeRate?: string;
    }[],
  ) {
    const input = [
      "Date completed (UTC),ID,Type,State,Description,Reference,Account,Payment currency,Total amount,Amount,Orig currency,Orig amount,Fee,Fee currency,Balance,Exchange rate",
      ...rows.map(
        ({
          amount,
          balance,
          date,
          type = "TOPUP",
          currency = "GBP",
          account = "wallet",
          originalCurrency = currency,
          fee = "0.00",
          exchangeRate = "",
        }) =>
          `${date},${randomUUID()},${type},COMPLETED,Synthetic movement,,${account},${currency},${amount},${amount},${originalCurrency},${amount},${fee},${currency},${balance},${exchangeRate}`,
      ),
    ].join("\n");
    const preview = await statements.preview(user, companyId, input);
    await statements.confirm(user, companyId, input, preview.fileHash);
    const ids = new Set(preview.rows.map((row) => row.transactionId));
    return (await statements.listTransactions(user, companyId)).filter((row) =>
      ids.has(row.transactionId),
    );
  }
  async function personalExpense(
    companyId: string,
    paidBy = user,
    date = "2026-10-15",
    minorUnits = "2400",
    currency: Currency = "GBP",
  ) {
    const category = (await categoryStore(database).loadCategories(paidBy, companyId)).items[0];
    if (!category) throw new Error("Synthetic expense category unavailable.");
    return personal.recordPersonalExpense(paidBy, companyId, {
      approvalId: randomUUID(),
      supplier: "Synthetic supplier",
      date,
      amount: { currency, minorUnits },
      category: category.id,
      categoryName: category.name,
      purpose: "Company hosting",
      receiptId: null,
    });
  }
  async function invoice(
    companyId: string,
    date = "2026-10-01",
    amount = "100.00",
    currency: Currency = "GBP",
  ) {
    const party = {
      name: "Synthetic company",
      addressLine1: "1 Example Road",
      addressLine2: "",
      city: "London",
      postalCode: "E1 1AA",
      country: "UK",
      email: "company@example.test",
    };
    const draft = await invoices.createDraft(user, companyId, {
      customer: party.name,
      buyer: { ...party, id: "customer" },
      seller: party,
      description: "Synthetic services",
      amount,
      currency,
      issueDate: date,
      dueDate: "2026-12-31",
    });
    return invoices.issue(user, companyId, draft.id, draft.version, draft.invoice);
  }
  const load = (companyId: string, date = "2026-11-30") =>
    store.loadBalanceSheet(user, companyId, date);
  return { ...fixture, store, personal, payments, movements, personalExpense, invoice, load };
}
