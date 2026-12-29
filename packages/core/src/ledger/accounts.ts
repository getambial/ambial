import { type Currency, isCurrency } from "../money/index.ts";
import { LedgerValidationError } from "./errors.ts";

export const accountTypes = ["asset", "liability", "equity", "income", "expense"] as const;
export type AccountType = (typeof accountTypes)[number];
export type NormalBalance = "debit" | "credit";

export type AccountInput = {
  id: string;
  code: string;
  name: string;
  type: AccountType;
  normalBalance?: NormalBalance;
  currency?: Currency;
  parentId?: string;
  archived?: boolean;
};

export type Account = Readonly<{
  id: string;
  code: string;
  name: string;
  type: AccountType;
  normalBalance: NormalBalance;
  currency?: Currency;
  parentId?: string;
  archived: boolean;
}>;

export type ChartOfAccounts = Readonly<{
  accounts: readonly Account[];
  get(id: string): Account | undefined;
  getByCode(code: string): Account | undefined;
  has(id: string): boolean;
  listByType(type: AccountType): readonly Account[];
}>;

export function normalBalanceOf(type: AccountType): NormalBalance {
  return type === "asset" || type === "expense" ? "debit" : "credit";
}

function isAccountType(value: unknown): value is AccountType {
  return typeof value === "string" && (accountTypes as readonly string[]).includes(value);
}

export function createChartOfAccounts(inputs: readonly AccountInput[]): ChartOfAccounts {
  const byId = new Map<string, Account>();
  const byCode = new Map<string, Account>();
  const accounts: Account[] = [];

  for (const input of inputs) {
    const id = typeof input.id === "string" ? input.id.trim() : "";
    const code = typeof input.code === "string" ? input.code.trim() : "";
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!id || !code || !name) {
      throw new LedgerValidationError(
        "invalid-account-id",
        "Account id, code, and name must be non-empty strings",
      );
    }
    if (!isAccountType(input.type)) {
      throw new LedgerValidationError(
        "invalid-account-type",
        `Invalid account type: ${input.type}`,
      );
    }
    if (
      input.normalBalance !== undefined &&
      input.normalBalance !== "debit" &&
      input.normalBalance !== "credit"
    ) {
      throw new LedgerValidationError(
        "invalid-normal-balance",
        `Invalid normal balance on account ${id}: ${String(input.normalBalance)}`,
      );
    }
    if (input.currency !== undefined && !isCurrency(input.currency)) {
      throw new LedgerValidationError(
        "invalid-currency",
        `Invalid currency on account ${id}: ${String(input.currency)}`,
      );
    }
    if (byId.has(id)) {
      throw new LedgerValidationError("duplicate-account-id", `Duplicate account id: ${id}`);
    }
    if (byCode.has(code)) {
      throw new LedgerValidationError("duplicate-account-code", `Duplicate account code: ${code}`);
    }
    const parentId = input.parentId?.trim() || undefined;
    const account: Account = Object.freeze({
      id,
      code,
      name,
      type: input.type,
      normalBalance: input.normalBalance ?? normalBalanceOf(input.type),
      ...(input.currency !== undefined ? { currency: input.currency } : {}),
      ...(parentId !== undefined ? { parentId } : {}),
      archived: Boolean(input.archived),
    });
    byId.set(id, account);
    byCode.set(code, account);
    accounts.push(account);
  }

  for (const account of accounts) {
    if (!account.parentId) continue;
    const parent = byId.get(account.parentId);
    if (!parent) {
      throw new LedgerValidationError(
        "unknown-parent-account",
        `Parent account not found: ${account.parentId}`,
      );
    }
    if (parent.type !== account.type) {
      throw new LedgerValidationError(
        "parent-type-mismatch",
        `Account ${account.id} (${account.type}) cannot have parent ${parent.id} (${parent.type})`,
      );
    }
    const seen = new Set<string>([account.id]);
    let cursor: Account | undefined = parent;
    while (cursor) {
      if (seen.has(cursor.id)) {
        throw new LedgerValidationError(
          "parent-cycle",
          `Account hierarchy cycle detected involving ${account.id}`,
        );
      }
      seen.add(cursor.id);
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
    }
  }

  const frozenAccounts = Object.freeze(
    [...accounts].sort(
      (a, b) =>
        (a.code < b.code ? -1 : a.code > b.code ? 1 : 0) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    ),
  );

  return Object.freeze({
    accounts: frozenAccounts,
    get(id: string) {
      return byId.get(id);
    },
    getByCode(code: string) {
      return byCode.get(code);
    },
    has(id: string) {
      return byId.has(id);
    },
    listByType(type: AccountType) {
      return frozenAccounts.filter((account) => account.type === type);
    },
  });
}
