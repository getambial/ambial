import { type Currency, type Money, createMoney } from "../money/index.ts";
import { type Account, type ChartOfAccounts, normalBalanceOf } from "./accounts.ts";
import { LedgerValidationError } from "./errors.ts";
import {
  type EntryDirection,
  type JournalEntry,
  type JournalLineInput,
  assertIsoCalendarDate,
  createJournalEntry,
} from "./journal.ts";

export type LedgerPeriod = Readonly<{ from: string; to: string }>;

export type AccountMovement = Readonly<{
  entryId: string;
  date: string;
  description: string;
  reference?: string;
  direction: EntryDirection;
  amount: Money;
  signedDelta: Money;
  runningBalance: Money;
  memo?: string;
}>;

export type CurrencyAccountLedger = Readonly<{
  currency: Currency;
  openingBalance: Money;
  movements: readonly AccountMovement[];
  closingBalance: Money;
}>;

export type AccountLedgerReport = Readonly<{
  account: Account;
  byCurrency: readonly CurrencyAccountLedger[];
}>;

export type TrialBalanceRow = Readonly<{
  account: Account;
  debits: Money;
  credits: Money;
  netDebit: Money;
  netCredit: Money;
  balance: Money;
}>;

export type CurrencyTrialBalance = Readonly<{
  currency: Currency;
  rows: readonly TrialBalanceRow[];
  totalDebits: Money;
  totalCredits: Money;
  balanced: boolean;
}>;

export type TrialBalanceReport = Readonly<{
  asOf: string;
  byCurrency: readonly CurrencyTrialBalance[];
}>;

export type AccountTotal = Readonly<{
  account: Account;
  amount: Money;
}>;

export type CurrencyIncomeStatement = Readonly<{
  currency: Currency;
  income: readonly AccountTotal[];
  expenses: readonly AccountTotal[];
  totalIncome: Money;
  totalExpenses: Money;
  netIncome: Money;
}>;

export type IncomeStatementReport = Readonly<{
  period: LedgerPeriod;
  byCurrency: readonly CurrencyIncomeStatement[];
}>;

export type CurrencyBalanceSheet = Readonly<{
  currency: Currency;
  assets: readonly AccountTotal[];
  liabilities: readonly AccountTotal[];
  equity: readonly AccountTotal[];
  currentEarnings: Money;
  totalAssets: Money;
  totalLiabilities: Money;
  totalEquity: Money;
  balanced: boolean;
}>;

export type LedgerBalanceSheetReport = Readonly<{
  asOf: string;
  byCurrency: readonly CurrencyBalanceSheet[];
}>;

function assertUniqueEntries(entries: readonly JournalEntry[]): void {
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.id)) {
      throw new LedgerValidationError(
        "duplicate-entry-id",
        `Duplicate journal entry id: ${entry.id}`,
      );
    }
    seen.add(entry.id);
  }
}

function assertPeriod(period: LedgerPeriod): void {
  assertIsoCalendarDate(period.from, "Period start");
  assertIsoCalendarDate(period.to, "Period end");
  if (period.from > period.to) {
    throw new LedgerValidationError(
      "invalid-period",
      `Period start ${period.from} must be on or before ${period.to}`,
    );
  }
}

function normalSignedDelta(
  account: Account,
  direction: EntryDirection,
  minorUnits: bigint,
): bigint {
  return account.normalBalance === direction ? minorUnits : -minorUnits;
}

/**
 * Signed delta oriented to the financial statement section's natural balance
 * (debit for asset/expense, credit for liability/equity/income), so contra-accounts
 * automatically net against their section instead of adding to it.
 */
function sectionSignedDelta(
  account: Account,
  direction: EntryDirection,
  minorUnits: bigint,
): bigint {
  return normalBalanceOf(account.type) === direction ? minorUnits : -minorUnits;
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortEntriesDeterministically(entries: readonly JournalEntry[]): JournalEntry[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => compareAscii(a.entry.date, b.entry.date) || a.index - b.index)
    .map(({ entry }) => entry);
}

export function accountLedger(
  chart: ChartOfAccounts,
  entries: readonly JournalEntry[],
  accountId: string,
  options: { from?: string; to?: string } = {},
): AccountLedgerReport {
  const account = chart.get(accountId);
  if (!account) {
    throw new LedgerValidationError("unknown-account", `Unknown account: ${accountId}`);
  }
  if (options.from !== undefined) assertIsoCalendarDate(options.from, "From date");
  if (options.to !== undefined) assertIsoCalendarDate(options.to, "To date");
  if (options.from !== undefined && options.to !== undefined && options.from > options.to) {
    throw new LedgerValidationError(
      "invalid-period",
      `Period start ${options.from} must be on or before ${options.to}`,
    );
  }
  assertUniqueEntries(entries);

  const ordered = sortEntriesDeterministically(entries);
  const openingByCurrency = new Map<Currency, bigint>();
  const runningByCurrency = new Map<Currency, bigint>();
  const movementsByCurrency = new Map<Currency, AccountMovement[]>();

  for (const entry of ordered) {
    if (options.to !== undefined && entry.date > options.to) continue;
    for (const line of entry.lines) {
      if (line.accountId !== account.id) continue;
      const currency = line.amount.currency;
      const delta = normalSignedDelta(account, line.direction, line.amount.minorUnits);

      if (options.from !== undefined && entry.date < options.from) {
        const next = (openingByCurrency.get(currency) ?? 0n) + delta;
        openingByCurrency.set(currency, next);
        runningByCurrency.set(currency, next);
        continue;
      }

      if (!openingByCurrency.has(currency)) openingByCurrency.set(currency, 0n);
      const next = (runningByCurrency.get(currency) ?? 0n) + delta;
      runningByCurrency.set(currency, next);
      const list = movementsByCurrency.get(currency) ?? [];
      list.push(
        Object.freeze({
          entryId: entry.id,
          date: entry.date,
          description: entry.description,
          ...(entry.reference !== undefined ? { reference: entry.reference } : {}),
          direction: line.direction,
          amount: line.amount,
          signedDelta: createMoney(delta, currency),
          runningBalance: createMoney(next, currency),
          ...(line.memo !== undefined ? { memo: line.memo } : {}),
        }),
      );
      movementsByCurrency.set(currency, list);
    }
  }

  const currencies = [
    ...new Set([...openingByCurrency.keys(), ...movementsByCurrency.keys()]),
  ].sort();
  return Object.freeze({
    account,
    byCurrency: Object.freeze(
      currencies.map((currency) => {
        const opening = openingByCurrency.get(currency) ?? 0n;
        const closing = runningByCurrency.get(currency) ?? opening;
        return Object.freeze({
          currency,
          openingBalance: createMoney(opening, currency),
          movements: Object.freeze(movementsByCurrency.get(currency) ?? []),
          closingBalance: createMoney(closing, currency),
        });
      }),
    ),
  });
}

export function trialBalance(
  chart: ChartOfAccounts,
  entries: readonly JournalEntry[],
  asOf: string,
): TrialBalanceReport {
  assertIsoCalendarDate(asOf, "Trial balance date");
  assertUniqueEntries(entries);

  const totals = new Map<Currency, Map<string, { debits: bigint; credits: bigint }>>();

  for (const entry of entries) {
    if (entry.date > asOf) continue;
    for (const line of entry.lines) {
      const account = chart.get(line.accountId);
      if (!account) {
        throw new LedgerValidationError("unknown-account", `Unknown account: ${line.accountId}`);
      }
      const currency = line.amount.currency;
      let byAccount = totals.get(currency);
      if (!byAccount) {
        byAccount = new Map();
        totals.set(currency, byAccount);
      }
      const current = byAccount.get(account.id) ?? { debits: 0n, credits: 0n };
      if (line.direction === "debit") current.debits += line.amount.minorUnits;
      else current.credits += line.amount.minorUnits;
      byAccount.set(account.id, current);
    }
  }

  const currencies = [...totals.keys()].sort();
  return Object.freeze({
    asOf,
    byCurrency: Object.freeze(
      currencies.map((currency) => {
        const byAccount =
          totals.get(currency) ?? new Map<string, { debits: bigint; credits: bigint }>();
        const rows: TrialBalanceRow[] = [];
        let totalDebits = 0n;
        let totalCredits = 0n;

        for (const account of chart.accounts) {
          const item = byAccount.get(account.id);
          if (!item || (item.debits === 0n && item.credits === 0n)) continue;
          const net = item.debits - item.credits;
          const netDebit = net > 0n ? net : 0n;
          const netCredit = net < 0n ? -net : 0n;
          totalDebits += netDebit;
          totalCredits += netCredit;
          const normalBalance = account.normalBalance === "debit" ? net : -net;
          rows.push(
            Object.freeze({
              account,
              debits: createMoney(item.debits, currency),
              credits: createMoney(item.credits, currency),
              netDebit: createMoney(netDebit, currency),
              netCredit: createMoney(netCredit, currency),
              balance: createMoney(normalBalance, currency),
            }),
          );
        }

        return Object.freeze({
          currency,
          rows: Object.freeze(rows),
          totalDebits: createMoney(totalDebits, currency),
          totalCredits: createMoney(totalCredits, currency),
          balanced: totalDebits === totalCredits,
        });
      }),
    ),
  });
}

export function incomeStatement(
  chart: ChartOfAccounts,
  entries: readonly JournalEntry[],
  period: LedgerPeriod,
  options: { excludeClosingEntries?: boolean } = {},
): IncomeStatementReport {
  assertPeriod(period);
  assertUniqueEntries(entries);
  const excludeClosing = options.excludeClosingEntries ?? true;

  const balances = new Map<Currency, Map<string, bigint>>();

  for (const entry of entries) {
    if (entry.date < period.from || entry.date > period.to) continue;
    if (excludeClosing && entry.isClosing) continue;
    for (const line of entry.lines) {
      const account = chart.get(line.accountId);
      if (!account) {
        throw new LedgerValidationError("unknown-account", `Unknown account: ${line.accountId}`);
      }
      if (account.type !== "income" && account.type !== "expense") continue;
      const currency = line.amount.currency;
      let byAccount = balances.get(currency);
      if (!byAccount) {
        byAccount = new Map();
        balances.set(currency, byAccount);
      }
      const delta = sectionSignedDelta(account, line.direction, line.amount.minorUnits);
      byAccount.set(account.id, (byAccount.get(account.id) ?? 0n) + delta);
    }
  }

  const currencies = [...balances.keys()].sort();
  return Object.freeze({
    period: Object.freeze({ ...period }),
    byCurrency: Object.freeze(
      currencies.map((currency) => {
        const byAccount = balances.get(currency) ?? new Map<string, bigint>();
        const income: AccountTotal[] = [];
        const expenses: AccountTotal[] = [];
        let totalIncome = 0n;
        let totalExpenses = 0n;

        for (const account of chart.accounts) {
          const amount = byAccount.get(account.id) ?? 0n;
          if (amount === 0n) continue;
          if (account.type === "income") {
            totalIncome += amount;
            income.push(Object.freeze({ account, amount: createMoney(amount, currency) }));
          } else if (account.type === "expense") {
            totalExpenses += amount;
            expenses.push(Object.freeze({ account, amount: createMoney(amount, currency) }));
          }
        }

        return Object.freeze({
          currency,
          income: Object.freeze(income),
          expenses: Object.freeze(expenses),
          totalIncome: createMoney(totalIncome, currency),
          totalExpenses: createMoney(totalExpenses, currency),
          netIncome: createMoney(totalIncome - totalExpenses, currency),
        });
      }),
    ),
  });
}

export function balanceSheet(
  chart: ChartOfAccounts,
  entries: readonly JournalEntry[],
  asOf: string,
): LedgerBalanceSheetReport {
  assertIsoCalendarDate(asOf, "Balance sheet date");
  assertUniqueEntries(entries);

  const balances = new Map<Currency, Map<string, bigint>>();

  for (const entry of entries) {
    if (entry.date > asOf) continue;
    for (const line of entry.lines) {
      const account = chart.get(line.accountId);
      if (!account) {
        throw new LedgerValidationError("unknown-account", `Unknown account: ${line.accountId}`);
      }
      const currency = line.amount.currency;
      let byAccount = balances.get(currency);
      if (!byAccount) {
        byAccount = new Map();
        balances.set(currency, byAccount);
      }
      const delta = sectionSignedDelta(account, line.direction, line.amount.minorUnits);
      byAccount.set(account.id, (byAccount.get(account.id) ?? 0n) + delta);
    }
  }

  const currencies = [...balances.keys()].sort();
  return Object.freeze({
    asOf,
    byCurrency: Object.freeze(
      currencies.map((currency) => {
        const byAccount = balances.get(currency) ?? new Map<string, bigint>();
        const assets: AccountTotal[] = [];
        const liabilities: AccountTotal[] = [];
        const equity: AccountTotal[] = [];
        let totalAssets = 0n;
        let totalLiabilities = 0n;
        let postedEquity = 0n;
        let unclosedIncome = 0n;
        let unclosedExpenses = 0n;

        for (const account of chart.accounts) {
          const amount = byAccount.get(account.id) ?? 0n;
          if (amount === 0n) continue;
          switch (account.type) {
            case "asset":
              totalAssets += amount;
              assets.push(Object.freeze({ account, amount: createMoney(amount, currency) }));
              break;
            case "liability":
              totalLiabilities += amount;
              liabilities.push(Object.freeze({ account, amount: createMoney(amount, currency) }));
              break;
            case "equity":
              postedEquity += amount;
              equity.push(Object.freeze({ account, amount: createMoney(amount, currency) }));
              break;
            case "income":
              unclosedIncome += amount;
              break;
            case "expense":
              unclosedExpenses += amount;
              break;
          }
        }

        const currentEarnings = unclosedIncome - unclosedExpenses;
        const totalEquity = postedEquity + currentEarnings;

        return Object.freeze({
          currency,
          assets: Object.freeze(assets),
          liabilities: Object.freeze(liabilities),
          equity: Object.freeze(equity),
          currentEarnings: createMoney(currentEarnings, currency),
          totalAssets: createMoney(totalAssets, currency),
          totalLiabilities: createMoney(totalLiabilities, currency),
          totalEquity: createMoney(totalEquity, currency),
          balanced: totalAssets === totalLiabilities + totalEquity,
        });
      }),
    ),
  });
}

/**
 * Generates an immutable period-closing journal entry dated on the closing period end
 * that zeroes income and expense balances within `[from, to]` (defaulting to all entries
 * through `date`) and transfers the net profit or loss per currency into the specified
 * credit-normal equity (Retained Earnings) account.
 * Returns null if all income and expense accounts in scope are already zero.
 * For multi-currency ledgers, `retainedEarningsAccountId` must not be currency-restricted.
 */
export function createClosingEntry(
  chart: ChartOfAccounts,
  entries: readonly JournalEntry[],
  options: {
    id: string;
    date: string;
    from?: string;
    to?: string;
    retainedEarningsAccountId: string;
    description?: string;
    reference?: string;
  },
): JournalEntry | null {
  assertIsoCalendarDate(options.date, "Closing entry date");
  const to = options.to ?? options.date;
  assertIsoCalendarDate(to, "Closing period end");
  if (options.date !== to) {
    throw new LedgerValidationError(
      "invalid-period",
      `Closing entry date ${options.date} must equal closing period end ${to}`,
    );
  }
  if (options.from !== undefined) {
    assertIsoCalendarDate(options.from, "Closing period start");
    if (options.from > to) {
      throw new LedgerValidationError(
        "invalid-period",
        `Period start ${options.from} must be on or before ${to}`,
      );
    }
  }
  const retainedEarnings = chart.get(options.retainedEarningsAccountId);
  if (retainedEarnings?.type !== "equity" || retainedEarnings.normalBalance !== "credit") {
    throw new LedgerValidationError(
      "invalid-retained-earnings-account",
      `Retained earnings account must be a credit-normal equity account: ${options.retainedEarningsAccountId}`,
    );
  }
  if (retainedEarnings.archived) {
    throw new LedgerValidationError(
      "archived-account",
      `Cannot close into archived retained earnings account: ${retainedEarnings.id}`,
    );
  }
  assertUniqueEntries(entries);
  const closingId = typeof options.id === "string" ? options.id.trim() : "";
  if (closingId && entries.some((entry) => entry.id === closingId)) {
    throw new LedgerValidationError(
      "duplicate-entry-id",
      `Duplicate journal entry id: ${closingId}`,
    );
  }

  const balances = new Map<Currency, Map<string, bigint>>();
  for (const entry of entries) {
    if (entry.date > to) continue;
    if (options.from !== undefined && entry.date < options.from) continue;
    for (const line of entry.lines) {
      const account = chart.get(line.accountId);
      if (!account) {
        throw new LedgerValidationError("unknown-account", `Unknown account: ${line.accountId}`);
      }
      if (account.type !== "income" && account.type !== "expense") continue;
      const currency = line.amount.currency;
      let byAccount = balances.get(currency);
      if (!byAccount) {
        byAccount = new Map();
        balances.set(currency, byAccount);
      }
      const delta = sectionSignedDelta(account, line.direction, line.amount.minorUnits);
      byAccount.set(account.id, (byAccount.get(account.id) ?? 0n) + delta);
    }
  }

  const lines: JournalLineInput[] = [];
  for (const currency of [...balances.keys()].sort()) {
    const byAccount = balances.get(currency) ?? new Map();
    let netProfit = 0n;
    for (const account of chart.accounts) {
      const balance = byAccount.get(account.id) ?? 0n;
      if (balance === 0n) continue;
      if (account.type === "income") {
        // Positive credit-normal income closes with a debit; negative income closes with a credit.
        netProfit += balance;
        lines.push({
          accountId: account.id,
          direction: balance > 0n ? "debit" : "credit",
          amount: createMoney(balance > 0n ? balance : -balance, currency),
        });
      } else if (account.type === "expense") {
        // Positive debit-normal expense closes with a credit; negative expense closes with a debit.
        netProfit -= balance;
        lines.push({
          accountId: account.id,
          direction: balance > 0n ? "credit" : "debit",
          amount: createMoney(balance > 0n ? balance : -balance, currency),
        });
      }
    }
    if (netProfit !== 0n) {
      lines.push({
        accountId: retainedEarnings.id,
        direction: netProfit > 0n ? "credit" : "debit",
        amount: createMoney(netProfit > 0n ? netProfit : -netProfit, currency),
      });
    }
  }

  if (lines.length === 0) return null;

  return createJournalEntry(
    chart,
    {
      id: options.id,
      date: options.date,
      description: options.description ?? `Period close through ${to}`,
      reference: options.reference,
      lines,
      isClosing: true,
    },
    { allowArchivedAccounts: true },
  );
}
