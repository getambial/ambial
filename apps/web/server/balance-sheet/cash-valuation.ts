import { MAX_RATE_AGE_DAYS, type ReportingRate, valueCashBalances } from "@ambial/core/reporting";
import { type AppCurrency, isAppCurrency } from "../../lib/currencies";
import type { CashValuation } from "../../lib/reports";
import { walletId } from "./evidence";
import type { BankRow } from "./queries";

export async function cashValuation(
  rows: readonly BankRow[],
  asOf: string,
  readRates: (from: string, to: string) => Promise<ReportingRate[]>,
  reportingCurrency: AppCurrency = "GBP",
): Promise<CashValuation> {
  const grouped = new Map<string, BankRow[]>();
  for (const row of rows) {
    if (row.evidence.completedDate > asOf) continue;
    const id = walletId(row);
    const wallet = grouped.get(id) ?? [];
    wallet.push(row);
    grouped.set(id, wallet);
  }
  const wallets = [...grouped].map(([id, history]): CashValuation["wallets"][number] => {
    const latest = history.at(-1);
    if (!latest) throw new Error("Wallet evidence unavailable.");
    const amount = latest.evidence.balance;
    const date = latest.evidence.completedDate;
    const day = history.filter((row) => row.evidence.completedDate === date);
    let issue: CashValuation["wallets"][number]["issue"] = null;
    if (
      latest.evidence.balanceMissing ||
      !amount ||
      amount.currency !== latest.evidence.amount.currency ||
      !/^-?\d+$/.test(amount.minorUnits)
    ) {
      issue = "missing-balance";
    } else if (!isAppCurrency(amount.currency)) {
      issue = "unsupported-currency";
    } else if (
      new Set(day.map((row) => row.source_file_hash)).size > 1 ||
      day.some((row, index) => {
        const previous = day[index - 1];
        return (
          previous &&
          BigInt(previous.evidence.balance.minorUnits) + BigInt(row.evidence.amount.minorUnits) !==
            BigInt(row.evidence.balance.minorUnits)
        );
      })
    ) {
      issue = "ambiguous-balance";
    }
    return {
      id,
      provider: latest.provider,
      account: latest.account,
      amount: issue === "missing-balance" || issue === "ambiguous-balance" ? null : amount,
      observedDate: issue === "missing-balance" ? null : date,
      converted: null,
      rate: null,
      issue,
    };
  });
  let rates: ReportingRate[] = [];
  if (
    wallets.some(
      (wallet) =>
        !wallet.issue &&
        wallet.amount &&
        wallet.amount.currency !== reportingCurrency &&
        BigInt(wallet.amount.minorUnits) !== 0n,
    )
  ) {
    const from = new Date(`${asOf}T00:00:00Z`);
    from.setUTCDate(from.getUTCDate() - MAX_RATE_AGE_DAYS);
    rates = await readRates(
      from.getUTCFullYear() < 1 ? "0001-01-01" : from.toISOString().slice(0, 10),
      asOf,
    );
  }
  const result = valueCashBalances(
    wallets.flatMap((wallet) =>
      wallet.amount && !wallet.issue ? [{ id: wallet.id, amount: wallet.amount }] : [],
    ),
    asOf,
    reportingCurrency,
    rates,
  );
  const valued = new Map(result.entries.map((entry) => [entry.id, entry]));
  for (const wallet of wallets) {
    const entry = valued.get(wallet.id);
    if (!entry) continue;
    wallet.converted = entry.converted;
    wallet.rate = entry.rate;
    if (!entry.converted) wallet.issue = "missing-rate";
  }
  const missingCount = wallets.filter((wallet) => wallet.issue !== null).length;
  return {
    currency: reportingCurrency,
    asOf,
    total: !wallets.length || missingCount ? null : result.total,
    missingCount,
    wallets,
  };
}
