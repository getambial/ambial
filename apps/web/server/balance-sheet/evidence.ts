import type { SerializedMoney } from "@ambial/core/money";
import type { BalanceEvent } from "@ambial/core/reporting";
import type { BalanceSheetIssue } from "../../lib/reports";
import {
  isStandardBankProvider,
  isSyncedBankProvider,
  syncedBankProviders,
} from "../../lib/statement-import";
import { statementExpenseAmount } from "../imports/expense-amount";
import { isStatementLoanRepayment } from "../imports/statement-loan-repayment";
import { isStatementPayment } from "../imports/statement-payment";
import { eligibleBankTreatments } from "../imports/statement-treatment";
import type { BankRow, OpeningBalanceRow, SyncedWalletBalanceRow } from "./queries";

export function walletId(row: BankRow) {
  if (row.wallet_id) return row.wallet_id;
  return JSON.stringify([row.provider, row.account, row.evidence.amount.currency]);
}

export function openingWalletId(row: OpeningBalanceRow) {
  if (row.wallet_id) return row.wallet_id;
  return JSON.stringify([row.provider, row.account, row.currency]);
}

export function syncedWalletId(
  row: Pick<SyncedWalletBalanceRow, "wallet_id" | "provider" | "account" | "currency">,
) {
  if (row.wallet_id) return row.wallet_id;
  return JSON.stringify([row.provider, row.account, row.currency]);
}

/**
 * Checks whether an API balance observation covers ALL imported transactions for a wallet.
 * Rejects missing observations and stale observations predating any imported movement
 * (including older-dated rows imported retroactively after the observation).
 */
export function balanceObservationCoversWallet(
  observation: SyncedWalletBalanceRow,
  walletRows: readonly BankRow[],
): boolean {
  if (
    observation.minor_units === null ||
    !observation.observed_date ||
    !(observation.observed_at instanceof Date)
  ) {
    return false;
  }
  const latestRow = walletRows.at(-1);
  if (!latestRow) return true;
  if (observation.observed_date < latestRow.evidence.completedDate) return false;
  const obsTime = observation.observed_at.getTime();
  for (const row of walletRows) {
    if (row.imported_at instanceof Date && obsTime < row.imported_at.getTime()) {
      // Historical statement rows with explicit running balances strictly predating the
      // observation date (such as backfilling an older CSV into an already-connected live
      // wallet) do not invalidate a newer API observation; reconciliation still verifies math.
      const isHistoricalStatementBackfill =
        !row.evidence.balanceMissing && row.evidence.completedDate < observation.observed_date;
      if (!isHistoricalStatementBackfill) {
        return false;
      }
    }
  }
  return true;
}

export function checkStatementHistory(
  rows: BankRow[],
  issues: Set<BalanceSheetIssue>,
  openingBalances: readonly OpeningBalanceRow[] = [],
  syncedBalances: readonly SyncedWalletBalanceRow[] = [],
  syncedProviders: readonly string[] = syncedBankProviders,
) {
  const walletOpenings = new Map<string, OpeningBalanceRow>();
  for (const opening of openingBalances) {
    if (opening.account_kind === "wallet") {
      walletOpenings.set(openingWalletId(opening), opening);
    }
  }
  const syncedByWallet = new Map<string, SyncedWalletBalanceRow>();
  for (const synced of syncedBalances) {
    if (isSyncedBankProvider(synced.provider, syncedProviders)) {
      syncedByWallet.set(syncedWalletId(synced), synced);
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
    const firstDate = wallet[0]?.evidence.completedDate;
    const latestDate = wallet.at(-1)?.evidence.completedDate;
    const hasSyncedRows = wallet.some((row) => isSyncedBankProvider(row.provider, syncedProviders));
    const synced = syncedByWallet.get(id);
    // Any known unresolved sync boundary or never-observed connected feed linked to this wallet
    // invalidates completeness even when historical CSV rows or an older source carry balances.
    if (
      synced?.unresolved_from_date ||
      (synced && (synced.minor_units === null || synced.has_unobserved_active_account))
    ) {
      issues.add("statement-gap");
    }
    // Validate late opening dates before selecting any reconciliation branch so a postdated
    // opening balance can never be substituted with zero while still being booked into cash.
    if (opening && firstDate && opening.as_of_date > firstDate) {
      issues.add("opening-balance");
      continue;
    }
    const allMissingBalances =
      hasSyncedRows &&
      wallet.every(
        (row) =>
          isSyncedBankProvider(row.provider, syncedProviders) &&
          Boolean(row.evidence.balanceMissing),
      );
    // API-synced feeds without per-row running balances reconcile opening + settled movements
    // against a covering dated balance observation so missing openings or gaps are never silently accepted.
    if (allMissingBalances) {
      const firstRow = wallet[0];
      const latestRow = wallet.at(-1);
      if (!firstRow || !latestRow) continue;
      if (
        !synced ||
        synced.minor_units === null ||
        !balanceObservationCoversWallet(synced, wallet)
      ) {
        if (!opening) issues.add("opening-balance");
        issues.add("statement-gap");
        continue;
      }
      const openingMinor = opening ? BigInt(opening.minor_units) : 0n;
      const netMovements = wallet.reduce(
        (sum, row) => sum + BigInt(row.evidence.amount.minorUnits),
        0n,
      );
      if (openingMinor + netMovements !== BigInt(synced.minor_units)) {
        issues.add(opening ? "statement-gap" : "opening-balance");
      }
      continue;
    }

    const openingMinor =
      opening && firstDate && opening.as_of_date <= firstDate ? BigInt(opening.minor_units) : 0n;
    let previous: bigint | undefined;
    let runningNet = 0n;
    let sawMissingSynced = false;
    let endedWithSyncedMissing = false;
    const filesByDate = new Map<string, Set<string>>();
    for (const row of wallet) {
      const date = row.evidence.completedDate;
      const movement = BigInt(row.evidence.amount.minorUnits);
      runningNet += movement;
      if (row.evidence.balanceMissing) {
        if (isSyncedBankProvider(row.provider, syncedProviders)) {
          sawMissingSynced = true;
          endedWithSyncedMissing = true;
          previous = undefined;
        } else {
          issues.add("statement-gap");
          previous = undefined;
        }
        continue;
      }
      endedWithSyncedMissing = false;
      const files = filesByDate.get(date) ?? new Set<string>();
      files.add(row.source_file_hash);
      filesByDate.set(date, files);
      const balance = BigInt(row.evidence.balance.minorUnits);
      if (previous === undefined) {
        if (sawMissingSynced) {
          // Verify continuity across a prior synced segment without running balances.
          if (openingMinor + runningNet !== balance) issues.add("statement-gap");
        } else {
          const expectedOpening =
            opening && opening.as_of_date <= date ? BigInt(opening.minor_units) : 0n;
          if (balance - movement !== expectedOpening) issues.add("opening-balance");
        }
      } else if (previous + movement !== balance) {
        issues.add("statement-gap");
      }
      previous = balance;
    }
    if (endedWithSyncedMissing) {
      if (
        !synced ||
        synced.minor_units === null ||
        !balanceObservationCoversWallet(synced, wallet)
      ) {
        if (!opening) issues.add("opening-balance");
        issues.add("statement-gap");
      } else if (openingMinor + runningNet !== BigInt(synced.minor_units)) {
        issues.add(opening ? "statement-gap" : "opening-balance");
      }
    } else if (
      synced &&
      synced.minor_units !== null &&
      synced.observed_date &&
      latestDate &&
      synced.observed_date >= latestDate
    ) {
      // A linked live feed observation on or after the latest statement row must cover the wallet
      // and reconcile with cumulative net movements even before live-feed rows have landed.
      if (
        !balanceObservationCoversWallet(synced, wallet) ||
        openingMinor + runningNet !== BigInt(synced.minor_units)
      ) {
        issues.add("statement-gap");
      }
    }
    for (const [date, files] of filesByDate) {
      // Separate files do not establish an order between transactions on the same day.
      if (files.size > 1) {
        issues.add("statement-gap");
        if (date === wallet[0]?.evidence.completedDate) issues.add("opening-balance");
      }
    }
  }

  // Dormant connected bank accounts (zero transactions up to asOf) must also reconcile:
  // never-observed accounts surface a gap, and observed non-zero balances require an explicit opening balance.
  for (const [id, synced] of syncedByWallet) {
    if (wallets.has(id)) continue;
    const opening = walletOpenings.get(id);
    if (synced.unresolved_from_date || synced.has_unobserved_active_account) {
      issues.add("statement-gap");
    }
    if (synced.minor_units === null) {
      if (!opening) issues.add("opening-balance");
      issues.add("statement-gap");
      continue;
    }
    const openingMinor = opening ? BigInt(opening.minor_units) : 0n;
    if (BigInt(synced.minor_units) !== openingMinor) {
      issues.add("opening-balance");
    }
  }
}

export function bankEvent(
  row: BankRow,
  invoiceAmounts: Map<string, SerializedMoney>,
  issues: Set<BalanceSheetIssue>,
  invoiceCustomers?: Map<string, string>,
  syncedProviders?: readonly string[],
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
    statementExpenseAmount(row.provider, evidence, syncedProviders) !== null &&
    row.expense.evidence_hash === row.evidence_hash &&
    row.expense.currency === amount.currency &&
    row.expense.minor_units === amount.minorUnits;

  if (
    (row.provider !== "revolut" && !isStandardBankProvider(row.provider, syncedProviders)) ||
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
  if (
    row.expense &&
    movement < 0n &&
    statementExpenseAmount(row.provider, evidence, syncedProviders)
  ) {
    kind = "bank-expense";
  } else if (
    row.advance &&
    isStatementPayment(row.provider, evidence.type, evidence.amount, syncedProviders)
  ) {
    kind = "advance";
  } else if (row.repayment && isStatementLoanRepayment(row.provider, evidence, syncedProviders)) {
    kind = "repayment";
  } else if (
    row.payment &&
    row.payment.evidence_hash === row.evidence_hash &&
    isStatementPayment(row.provider, evidence.type, evidence.amount, syncedProviders) &&
    invoiceAmount?.currency === amount.currency &&
    invoiceAmount.minorUnits === amount.minorUnits
  ) {
    kind = "invoice-payment";
  } else if (
    row.treatment &&
    eligibleBankTreatments(row.provider, evidence, syncedProviders).includes(row.treatment.kind)
  ) {
    kind = row.treatment.kind;
  } else if (
    row.stripePayout &&
    movement > 0n &&
    (isStatementPayment(row.provider, evidence.type, evidence.amount, syncedProviders) ||
      eligibleBankTreatments(row.provider, evidence, syncedProviders).some(
        (k) => k === "other-income" || k === "expense-refund",
      ))
  ) {
    kind = "processor-payout-net";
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
