import { type Currency, type Money, createMoney, moneyDecimal } from "../money/index.ts";
import type { ChartOfAccounts } from "./accounts.ts";
import { LedgerValidationError } from "./errors.ts";

export type EntryDirection = "debit" | "credit";

export type JournalLineInput = {
  accountId: string;
  direction: EntryDirection;
  amount: Money;
  memo?: string;
};

export type JournalLine = Readonly<{
  accountId: string;
  direction: EntryDirection;
  amount: Money;
  memo?: string;
}>;

export type JournalEntryInput = {
  id: string;
  date: string;
  description: string;
  reference?: string;
  lines: readonly JournalLineInput[];
  metadata?: Readonly<Record<string, string>>;
  reversesEntryId?: string;
  isClosing?: boolean;
};

export type JournalEntry = Readonly<{
  id: string;
  date: string;
  description: string;
  reference?: string;
  lines: readonly JournalLine[];
  metadata?: Readonly<Record<string, string>>;
  reversesEntryId?: string;
  isClosing?: boolean;
}>;

export function isIsoCalendarDate(value: string): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function assertIsoCalendarDate(value: string, label = "Date"): void {
  if (!isIsoCalendarDate(value)) {
    throw new LedgerValidationError("invalid-date", `${label} must be a valid YYYY-MM-DD date`);
  }
}

export type CreateJournalEntryOptions = {
  allowArchivedAccounts?: boolean;
};

/**
 * Validates and constructs an immutable double-entry journal entry.
 * Enforces that debits equal credits independently for every currency in the entry.
 */
export function createJournalEntry(
  chart: ChartOfAccounts,
  input: JournalEntryInput,
  options: CreateJournalEntryOptions = {},
): JournalEntry {
  const id = typeof input.id === "string" ? input.id.trim() : "";
  if (!id) {
    throw new LedgerValidationError("empty-entry-id", "Journal entry id must be non-empty");
  }
  assertIsoCalendarDate(input.date, "Journal entry date");
  const description = typeof input.description === "string" ? input.description.trim() : "";
  if (!description) {
    throw new LedgerValidationError(
      "empty-description",
      "Journal entry description must be non-empty",
    );
  }
  if (!Array.isArray(input.lines) || input.lines.length < 2) {
    throw new LedgerValidationError(
      "insufficient-lines",
      "Journal entry must have at least two lines",
    );
  }

  const netByCurrency = new Map<Currency, bigint>();
  const lines: JournalLine[] = [];

  for (const line of input.lines) {
    const account = chart.get(line.accountId);
    if (!account) {
      throw new LedgerValidationError("unknown-account", `Unknown account: ${line.accountId}`);
    }
    if (account.archived && !options.allowArchivedAccounts) {
      throw new LedgerValidationError(
        "archived-account",
        `Cannot post to archived account: ${account.id}`,
      );
    }
    if (line.direction !== "debit" && line.direction !== "credit") {
      throw new LedgerValidationError(
        "invalid-direction",
        `Invalid entry direction: ${String(line.direction)}`,
      );
    }
    const amount = createMoney(line.amount.minorUnits, line.amount.currency);
    if (amount.minorUnits <= 0n) {
      throw new LedgerValidationError(
        "non-positive-amount",
        `Journal line amount must be positive for account ${account.id}`,
      );
    }
    if (account.currency && account.currency !== amount.currency) {
      throw new LedgerValidationError(
        "currency-mismatch",
        `Account ${account.id} requires ${account.currency}, received ${amount.currency}`,
      );
    }

    const delta = line.direction === "debit" ? amount.minorUnits : -amount.minorUnits;
    netByCurrency.set(amount.currency, (netByCurrency.get(amount.currency) ?? 0n) + delta);

    const memo = line.memo?.trim() || undefined;
    lines.push(
      Object.freeze({
        accountId: account.id,
        direction: line.direction,
        amount,
        ...(memo !== undefined ? { memo } : {}),
      }),
    );
  }

  for (const [currency, net] of netByCurrency) {
    if (net !== 0n) {
      const diff = moneyDecimal(createMoney(net < 0n ? -net : net, currency));
      const side = net > 0n ? "debits exceed credits" : "credits exceed debits";
      throw new LedgerValidationError(
        "unbalanced-entry",
        `Journal entry ${id} is unbalanced in ${currency}: ${side} by ${diff}`,
      );
    }
  }

  const reference = input.reference?.trim() || undefined;
  const reversesEntryId = input.reversesEntryId?.trim() || undefined;
  const metadata = input.metadata ? Object.freeze({ ...input.metadata }) : undefined;

  return Object.freeze({
    id,
    date: input.date,
    description,
    ...(reference !== undefined ? { reference } : {}),
    lines: Object.freeze(lines),
    ...(metadata !== undefined ? { metadata } : {}),
    ...(reversesEntryId !== undefined ? { reversesEntryId } : {}),
    ...(input.isClosing ? { isClosing: true } : {}),
  });
}

export function reverseJournalEntry(
  chart: ChartOfAccounts,
  original: JournalEntry,
  options: {
    id: string;
    date: string;
    description?: string;
    reference?: string;
    metadata?: Readonly<Record<string, string>>;
  },
): JournalEntry {
  return createJournalEntry(
    chart,
    {
      id: options.id,
      date: options.date,
      description: options.description ?? `Reversal of ${original.description}`,
      reference: options.reference ?? original.reference,
      reversesEntryId: original.id,
      ...(original.isClosing ? { isClosing: true } : {}),
      metadata: options.metadata,
      lines: original.lines.map((line) => ({
        accountId: line.accountId,
        direction: line.direction === "debit" ? "credit" : "debit",
        amount: line.amount,
        ...(line.memo !== undefined ? { memo: line.memo } : {}),
      })),
    },
    { allowArchivedAccounts: true },
  );
}
