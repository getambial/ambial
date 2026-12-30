import type { SerializedMoney } from "@ambial/core/money";
import type { BalanceEvent } from "@ambial/core/reporting";
import type { BalanceSheetIssue } from "../../lib/reports";
import { isStandardBankProvider, isSyncedBankProvider } from "../../lib/statement-import";
import { statementExpenseAmount } from "../imports/expense-amount";
import { isStatementLoanRepayment } from "../imports/statement-loan-repayment";
import { isStatementPayment } from "../imports/statement-payment";
import { eligibleBankTreatments } from "../imports/statement-treatment";
import type { BankRow, OpeningBalanceRow } from "./queries";

export function walletId(row: BankRow) {
  return JSON.stringify([row.provider, row.account, row.evidence.amount.currency]);
}

export function openingWalletId(row: OpeningBalanceRow) {
  return JSON.stringify([row.provider, row.account, row.currency]);
}

export function checkStatementHistory(
  rows: BankRow[],
  issues: Set<BalanceSheetIssue>,
  openingBalances: readonly OpeningBalanceRow[] = [],
) {
  const walletOpenings = new Map<string, OpeningBalanceRow>();
  for (const opening of openingBalances) {
    if (opening.account_kind === "wallet") {
      walletOpenings.set(openingWalletId(opening), opening);
    }
  }
  const wallets = new Map<string, BankRow[]>();
  for (const row of rows) {
    const id = walletId(row);
    const wallet = wallets.get(id) ?? [];
    wallet.push(row);
    wallets.set(id, wallet);
  }
  for (const [id, wallet] of wallets) {
    const opening = walletOpenings.get(id);
    const syncedFeed =
      wallet.length > 0 && wallet.every((row) => isSyncedBankProvider(row.provider));
    const allMissingBalances =
      syncedFeed && wallet.every((row) => Boolean(row.evidence.balanceMissing));
    // API-synced feeds without per-row running balances (e.g. Starling feed items) rely on
    // authoritative settled transaction streams + optional opening balance rather than CSV running balances.
    if (allMissingBalances) continue;

    let previous: bigint | undefined;
    const filesByDate = new Map<string, Set<string>>();
    for (const row of wallet) {
      const date = row.evidence.completedDate;
      const files = filesByDate.get(date) ?? new Set<string>();
      files.add(row.source_file_hash);
      filesByDate.set(date, files);
      if (row.evidence.balanceMissing) {
        issues.add("statement-gap");
        previous = undefined;
        continue;
      }
      const movement = BigInt(row.evidence.amount.minorUnits);
      const balance = BigInt(row.evidence.balance.minorUnits);
      if (previous === undefined) {
        const expectedOpening =
          opening && opening.as_of_date <= date ? BigInt(opening.minor_units) : 0n;
        if (balance - movement !== expectedOpening) issues.add("opening-balance");
      }
      if (previous !== undefined && previous + movement !== balance) issues.add("statement-gap");
      previous = balance;
    }
    for (const [date, files] of filesByDate) {
      // Separate files do not establish an order between transactions on the same day.
      if (files.size > 1) {
        issues.add("statement-gap");
        if (date === wallet[0]?.evidence.completedDate) issues.add("opening-balance");
      }
    }
  }
}

export function bankEvent(
  row: BankRow,
  invoiceAmounts: Map<string, SerializedMoney>,
  issues: Set<BalanceSheetIssue>,
  invoiceCustomers?: Map<string, string>,
): BalanceEvent | null {
  const evidence = row.evidence;
  const movement = BigInt(evidence.amount.minorUnits);
  const amount = {
    ...evidence.amount,
    minorUnits: (movement < 0n ? -movement : movement).toString(),
  };
  const treatments = [
    row.expense,
    row.advance,
    row.repayment,
    row.payment,
    row.treatment,
    row.stripePayout,
  ].filter(Boolean);
  const settledCardOrFeeExpense =
    row.expense !== null &&
    treatments.length === 1 &&
    movement < 0n &&
    statementExpenseAmount(row.provider, evidence) !== null &&
    row.expense.evidence_hash === row.evidence_hash &&
    row.expense.currency === amount.currency &&
    row.expense.minor_units === amount.minorUnits;

  if (
    (row.provider !== "revolut" && !isStandardBankProvider(row.provider)) ||
    evidence.type === "EXCHANGE" ||
    movement === 0n ||
    treatments.length > 1 ||
    (!settledCardOrFeeExpense &&
      (evidence.exchangeRate !== null ||
        evidence.fee.minorUnits !== "0" ||
        evidence.originalAmount.currency !== amount.currency ||
        evidence.originalAmount.minorUnits !== evidence.amount.minorUnits ||
        evidence.paymentAmount.currency !== amount.currency ||
        evidence.paymentAmount.minorUnits !== evidence.amount.minorUnits))
  ) {
    issues.add("unsupported");
    return null;
  }
  let kind: BalanceEvent["kind"];
  let payerId: string | undefined;
  const treatment =
    row.expense ?? row.advance ?? row.repayment ?? row.treatment ?? row.stripePayout;
  const invoiceAmount = row.payment ? invoiceAmounts.get(row.payment.invoice_id) : undefined;
  if (treatment) {
    if (
      treatment.evidence_hash !== row.evidence_hash ||
      treatment.currency !== amount.currency ||
      treatment.minor_units !== amount.minorUnits
    ) {
      issues.add("unsupported");
      return null;
    }
    payerId = treatment.payer_id;
  }
  if (row.expense && movement < 0n && statementExpenseAmount(row.provider, evidence)) {
    kind = "bank-expense";
  } else if (row.advance && isStatementPayment(row.provider, evidence.type, evidence.amount)) {
    kind = "advance";
  } else if (row.repayment && isStatementLoanRepayment(row.provider, evidence)) {
    kind = "repayment";
  } else if (
    row.payment &&
    row.payment.evidence_hash === row.evidence_hash &&
    isStatementPayment(row.provider, evidence.type, evidence.amount) &&
    invoiceAmount?.currency === amount.currency &&
    invoiceAmount.minorUnits === amount.minorUnits
  ) {
    kind = "invoice-payment";
  } else if (
    row.treatment &&
    eligibleBankTreatments(row.provider, evidence).includes(row.treatment.kind)
  ) {
    kind = row.treatment.kind;
  } else if (
    row.stripePayout &&
    movement > 0n &&
    (isStatementPayment(row.provider, evidence.type, evidence.amount) ||
      eligibleBankTreatments(row.provider, evidence).some(
        (k) => k === "other-income" || k === "expense-refund",
      ))
  ) {
    kind = "stripe-payout-net";
  } else {
    issues.add(treatments.length ? "unsupported" : "unreviewed");
    return null;
  }
  const taxAmount =
    kind === "bank-expense" &&
    row.expense?.vat_minor_units &&
    BigInt(row.expense.vat_minor_units) > 0n
      ? { currency: amount.currency, minorUnits: row.expense.vat_minor_units }
      : undefined;
  const customerId =
    kind === "invoice-payment" && row.payment
      ? invoiceCustomers?.get(row.payment.invoice_id)
      : undefined;
  return {
    kind,
    amount,
    ...(taxAmount ? { taxAmount } : {}),
    ...(customerId ? { customerId } : {}),
    payerId,
    walletId: walletId(row),
    source: {
      kind: "transaction",
      id: row.id,
      label: evidence.description,
      date: evidence.completedDate,
    },
  };
}
