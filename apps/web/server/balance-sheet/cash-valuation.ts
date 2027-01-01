import { isCurrency } from "@ambial/core/money";
import {
  MAX_RATE_AGE_DAYS,
  type ValuationRateInput,
  valueCashBalances,
} from "@ambial/core/reporting";
import { type ReportingCurrency, isEcbBackedCurrency } from "../../lib/currencies";
import type { CashValuation } from "../../lib/reports";
import { isSyncedBankProvider, syncedBankProviders } from "../../lib/statement-import";
import { balanceObservationCoversWallet, syncedWalletId, walletId } from "./evidence";
import type { BankRow, SyncedWalletBalanceRow } from "./queries";

const ECB_PIVOT_CURRENCIES = ["EUR"] as const;

export async function cashValuation(
  rows: readonly BankRow[],
  asOf: string,
  readRates: (from: string, to: string) => Promise<readonly ValuationRateInput[]>,
  reportingCurrency: ReportingCurrency = "GBP",
  syncedBalances: readonly SyncedWalletBalanceRow[] = [],
  syncedProviders: readonly string[] = syncedBankProviders,
): Promise<CashValuation> {
  const syncedByWallet = new Map<string, SyncedWalletBalanceRow>();
  for (const row of syncedBalances) {
    if (!isSyncedBankProvider(row.provider, syncedProviders)) continue;
    if (row.observed_date && row.observed_date > asOf) continue;
    syncedByWallet.set(syncedWalletId(row), row);
  }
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
    // Look up any linked live-feed observation by durable wallet identity regardless of whether
    // the latest transaction row came from CSV or the live connector.
    const candidateSynced = syncedByWallet.get(id);
    // Reject missing or stale API balance observations that predate ANY imported movement in the wallet.
    const synced =
      candidateSynced &&
      candidateSynced.minor_units !== null &&
      balanceObservationCoversWallet(candidateSynced, history)
        ? candidateSynced
        : undefined;
    const rowHasBalance =
      !latest.evidence.balanceMissing &&
      Boolean(latest.evidence.balance) &&
      latest.evidence.balance.currency === latest.evidence.amount.currency &&
      /^-?\d+$/.test(latest.evidence.balance.minorUnits);
    const preferSynced = Boolean(
      synced &&
        synced.minor_units !== null &&
        (!rowHasBalance ||
          (synced.observed_date !== null && synced.observed_date >= latest.evidence.completedDate)),
    );
    const amount =
      preferSynced && synced && synced.minor_units !== null
        ? { currency: synced.currency, minorUnits: synced.minor_units }
        : rowHasBalance
          ? latest.evidence.balance
          : latest.evidence.balance;
    const date =
      preferSynced && synced?.observed_date ? synced.observed_date : latest.evidence.completedDate;
    const day = history.filter(
      (row) => row.evidence.completedDate === latest.evidence.completedDate,
    );
    let issue: CashValuation["wallets"][number]["issue"] = null;
    const isZeroBalance =
      Boolean(amount) && /^-?\d+$/.test(amount.minorUnits) && BigInt(amount.minorUnits) === 0n;
    const linkedNeverObserved = Boolean(
      candidateSynced &&
        (candidateSynced.minor_units === null || candidateSynced.has_unobserved_active_account),
    );
    const latestUnresolvedDate =
      candidateSynced?.latest_unresolved_from_date ?? candidateSynced?.unresolved_from_date;
    const unresolvedAfterBalance = Boolean(
      latestUnresolvedDate && (!date || latestUnresolvedDate > date),
    );
    if ((!rowHasBalance && !synced) || linkedNeverObserved || unresolvedAfterBalance) {
      issue = "missing-balance";
    } else if (
      !amount ||
      !isCurrency(amount.currency) ||
      (!isZeroBalance && !isEcbBackedCurrency(amount.currency))
    ) {
      issue = "unsupported-currency";
    } else if (
      !preferSynced &&
      rowHasBalance &&
      (new Set(day.map((row) => row.source_file_hash)).size > 1 ||
        day.some((row, index) => {
          const previous = day[index - 1];
          return (
            previous &&
            BigInt(previous.evidence.balance.minorUnits) +
              BigInt(row.evidence.amount.minorUnits) !==
              BigInt(row.evidence.balance.minorUnits)
          );
        }))
    ) {
      issue = "ambiguous-balance";
    }
    return {
      id,
      provider: latest.provider,
      account: latest.wallet_name ?? latest.account,
      amount: issue === "missing-balance" || issue === "ambiguous-balance" ? null : amount,
      observedDate: issue === "missing-balance" ? null : date,
      converted: null,
      rate: null,
      issue,
    };
  });

  // Include dormant connected bank accounts (both observed and never-observed) with zero transactions up to asOf.
  for (const [id, synced] of syncedByWallet) {
    if (grouped.has(id)) continue;
    const latestUnresolvedDate = synced.latest_unresolved_from_date ?? synced.unresolved_from_date;
    const unresolvedAfterBalance = Boolean(
      latestUnresolvedDate &&
        (!synced.observed_date || latestUnresolvedDate > synced.observed_date),
    );
    const hasObservation =
      synced.minor_units !== null &&
      Boolean(synced.observed_date) &&
      !synced.has_unobserved_active_account &&
      !unresolvedAfterBalance;
    const isZero = synced.minor_units !== null && BigInt(synced.minor_units) === 0n;
    const supported =
      isCurrency(synced.currency) && (isZero || isEcbBackedCurrency(synced.currency));
    const issue: CashValuation["wallets"][number]["issue"] = !hasObservation
      ? "missing-balance"
      : supported
        ? null
        : "unsupported-currency";
    wallets.push({
      id,
      provider: synced.provider,
      account: synced.account,
      amount:
        !issue && synced.minor_units !== null
          ? { currency: synced.currency, minorUnits: synced.minor_units }
          : null,
      observedDate: !issue ? synced.observed_date : null,
      converted: null,
      rate: null,
      issue,
    });
  }

  let rates: readonly ValuationRateInput[] = [];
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
    { maxAgeDays: MAX_RATE_AGE_DAYS, pivotCurrencies: ECB_PIVOT_CURRENCIES },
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
