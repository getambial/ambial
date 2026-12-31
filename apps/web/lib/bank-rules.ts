import { type Currency, isCurrency, parseMoney } from "@ambial/core/money";
import { normalizeMerchantKey } from "./category-suggestions";
import type { ExpenseCategoryChoice } from "./expenses";
import { MAX_EXPENSE_DESCRIPTION_LENGTH } from "./expenses";
import { isDateLocked } from "./period-locks";
import type { ImportedStatementRow } from "./statement-import";
import type { VatSettings } from "./vat";

export const BANK_RULE_MATCH_FIELDS = [
  "description_or_reference",
  "description",
  "reference",
] as const;
export type BankRuleMatchField = (typeof BANK_RULE_MATCH_FIELDS)[number];

export const BANK_RULE_MATCH_OPERATORS = ["contains", "starts_with", "exact"] as const;
export type BankRuleMatchOperator = (typeof BANK_RULE_MATCH_OPERATORS)[number];

export const MAX_BANK_RULE_NAME_LENGTH = 120;
export const MAX_BANK_RULE_MATCH_VALUE_LENGTH = 120;
export const MAX_BANK_RULE_ACCOUNT_LENGTH = 120;

export type BankRule = {
  id: string;
  companyId: string;
  name: string;
  position: number;
  enabled: boolean;
  autoApprove: boolean;
  actionType: "expense";
  matchField: BankRuleMatchField;
  matchOperator: BankRuleMatchOperator;
  matchValue: string;
  accountFilter: string | null;
  currencyFilter: Currency | null;
  /** Exact unsigned bigint minor-unit lower bound (serialized string, never float). */
  minAmountMinor: string | null;
  /** Exact unsigned bigint minor-unit upper bound (serialized string, never float). */
  maxAmountMinor: string | null;
  categoryId: string;
  categoryName: string;
  categoryArchived: boolean;
  vatRateId: string | null;
  expenseDescription: string | null;
  createdAt: string;
  updatedAt: string;
};

export type BankRuleInput = {
  name: string;
  enabled?: boolean;
  autoApprove?: boolean;
  matchField?: BankRuleMatchField;
  matchOperator?: BankRuleMatchOperator;
  matchValue: string;
  accountFilter?: string | null;
  currencyFilter?: string | null;
  minAmountMinor?: string | null;
  maxAmountMinor?: string | null;
  categoryId: string;
  vatRateId?: string | null;
  expenseDescription?: string | null;
};

export type BankRuleCandidateTransaction = Pick<
  ImportedStatementRow,
  "id" | "description" | "reference" | "account" | "amount" | "completedDate"
>;

export type BankRuleMatch = {
  rule: BankRule;
  transactionId: string;
  /** Effective VAT rate ID to apply (omitted when VAT does not apply to this date/company). */
  effectiveVatRateId: string | null;
  /** True when the rule specifies a VAT rate but the company is not VAT-registered on this date. */
  vatSkippedForDate: boolean;
};

export type BankRuleBatchItemInput = {
  transactionId: string;
  evidenceHash: string;
  ruleId: string;
  category: string;
  categoryName: string;
  vatRateId?: string;
  expenseDescription?: string;
};

export type ApplyBankRuleBatchInput = {
  approvalId: string;
  items: BankRuleBatchItemInput[];
};

export type NormalizedBankRuleInput = {
  name: string;
  enabled: boolean;
  autoApprove: boolean;
  matchField: BankRuleMatchField;
  matchOperator: BankRuleMatchOperator;
  matchValue: string;
  accountFilter: string | null;
  currencyFilter: Currency | null;
  minAmountMinor: string | null;
  maxAmountMinor: string | null;
  categoryId: string;
  vatRateId: string | null;
  expenseDescription: string | null;
};

function normalizeRuleText(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function parseUnsignedMinor(raw: unknown): string | null | "invalid" {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") return "invalid";
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^\d+$/.test(trimmed)) return "invalid";
  try {
    const parsed = BigInt(trimmed);
    if (parsed < 0n) return "invalid";
    return parsed.toString();
  } catch {
    return "invalid";
  }
}

/**
 * Parses a human decimal amount string (e.g. "25.00" GBP, "1500" JPY, "12.500" KWD) into an
 * unsigned bigint minor-unit string using `@ambial/core/money` without floating-point math.
 */
export function parseRuleAmountBound(
  rawDecimal: string,
  currency: Currency,
): string | null | "invalid" {
  const trimmed = rawDecimal.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("-")) return "invalid";
  try {
    const money = parseMoney(trimmed, currency);
    if (money.minorUnits < 0n) return "invalid";
    return money.minorUnits.toString();
  } catch {
    return "invalid";
  }
}

export function normalizeBankRuleInput(
  input: BankRuleInput,
): { ok: true; value: NormalizedBankRuleInput } | { ok: false; error: string } {
  if (!input || typeof input !== "object") {
    return { ok: false, error: "Enter valid rule details." };
  }
  const matchValue = typeof input.matchValue === "string" ? input.matchValue.trim() : "";
  if (!matchValue || matchValue.length > MAX_BANK_RULE_MATCH_VALUE_LENGTH) {
    return { ok: false, error: "Enter match text up to 120 characters." };
  }

  if (input.name !== undefined && typeof input.name !== "string") {
    return { ok: false, error: "Rule name must be text." };
  }
  const rawName = typeof input.name === "string" ? input.name.trim() : "";
  const name = rawName || matchValue;
  if (!name || name.length > MAX_BANK_RULE_NAME_LENGTH) {
    return { ok: false, error: "Enter a rule name up to 120 characters." };
  }

  const matchField: BankRuleMatchField =
    input.matchField === undefined ? "description_or_reference" : input.matchField;
  if (!BANK_RULE_MATCH_FIELDS.includes(matchField)) {
    return { ok: false, error: "Choose a valid match field." };
  }

  const matchOperator: BankRuleMatchOperator =
    input.matchOperator === undefined ? "contains" : input.matchOperator;
  if (!BANK_RULE_MATCH_OPERATORS.includes(matchOperator)) {
    return { ok: false, error: "Choose a valid match operator." };
  }

  const categoryId = typeof input.categoryId === "string" ? input.categoryId.trim() : "";
  if (!categoryId) {
    return { ok: false, error: "Choose an expense category." };
  }

  let accountFilter: string | null = null;
  if (input.accountFilter !== undefined && input.accountFilter !== null) {
    if (typeof input.accountFilter !== "string") {
      return { ok: false, error: "Account filter must be text." };
    }
    const trimmed = input.accountFilter.trim();
    if (trimmed.length > MAX_BANK_RULE_ACCOUNT_LENGTH) {
      return { ok: false, error: "Account filter is too long." };
    }
    accountFilter = trimmed || null;
  }

  let currencyFilter: Currency | null = null;
  if (input.currencyFilter !== undefined && input.currencyFilter !== null) {
    if (typeof input.currencyFilter !== "string") {
      return { ok: false, error: "Choose a valid currency." };
    }
    const code = input.currencyFilter.trim().toUpperCase();
    if (code) {
      if (!isCurrency(code)) return { ok: false, error: "Choose a valid ISO currency." };
      currencyFilter = code;
    }
  }

  const minAmountMinor = parseUnsignedMinor(input.minAmountMinor);
  if (minAmountMinor === "invalid") {
    return { ok: false, error: "Minimum amount must be a valid non-negative amount." };
  }
  const maxAmountMinor = parseUnsignedMinor(input.maxAmountMinor);
  if (maxAmountMinor === "invalid") {
    return { ok: false, error: "Maximum amount must be a valid non-negative amount." };
  }
  if ((minAmountMinor !== null || maxAmountMinor !== null) && !currencyFilter) {
    return { ok: false, error: "Choose a currency before setting an amount range." };
  }
  if (
    minAmountMinor !== null &&
    maxAmountMinor !== null &&
    BigInt(minAmountMinor) > BigInt(maxAmountMinor)
  ) {
    return { ok: false, error: "Minimum amount cannot be greater than maximum amount." };
  }

  let vatRateId: string | null = null;
  if (input.vatRateId !== undefined && input.vatRateId !== null) {
    if (typeof input.vatRateId !== "string") {
      return { ok: false, error: "Choose a valid VAT rate." };
    }
    vatRateId = input.vatRateId.trim() || null;
  }

  let expenseDescription: string | null = null;
  if (input.expenseDescription !== undefined && input.expenseDescription !== null) {
    if (typeof input.expenseDescription !== "string") {
      return { ok: false, error: "Description must be text." };
    }
    if (input.expenseDescription.length > MAX_EXPENSE_DESCRIPTION_LENGTH) {
      return {
        ok: false,
        error: `Description must be ${MAX_EXPENSE_DESCRIPTION_LENGTH} characters or fewer.`,
      };
    }
    expenseDescription = input.expenseDescription.trim() || null;
  }

  const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
  const autoApprove = input.autoApprove === undefined ? false : Boolean(input.autoApprove);

  return {
    ok: true,
    value: {
      name,
      enabled,
      autoApprove,
      matchField,
      matchOperator,
      matchValue,
      accountFilter,
      currencyFilter,
      minAmountMinor,
      maxAmountMinor,
      categoryId,
      vatRateId,
      expenseDescription,
    },
  };
}

/** Suggests a clean default match string from a raw bank statement description. */
export function suggestRuleMatchValue(description: string): string {
  const cleaned = normalizeMerchantKey(description);
  if (cleaned.length >= 2) return cleaned.slice(0, MAX_BANK_RULE_MATCH_VALUE_LENGTH);
  return description.trim().replace(/\s+/g, " ").slice(0, MAX_BANK_RULE_MATCH_VALUE_LENGTH);
}

function matchesText(haystack: string, needle: string, operator: BankRuleMatchOperator): boolean {
  if (!haystack || !needle) return false;
  switch (operator) {
    case "contains":
      return haystack.includes(needle);
    case "starts_with":
      return haystack.startsWith(needle);
    case "exact":
      return haystack === needle;
  }
}

export type RuleMatchCriteria = Pick<
  BankRule,
  | "matchField"
  | "matchOperator"
  | "matchValue"
  | "accountFilter"
  | "currencyFilter"
  | "minAmountMinor"
  | "maxAmountMinor"
>;

/**
 * Pure deterministic matcher evaluating whether one bank rule's conditions match a transaction.
 * Compares money bounds in exact `bigint` minor units and requires matching ISO currency.
 */
export function doesBankRuleMatchTransaction(
  criteria: RuleMatchCriteria,
  tx: BankRuleCandidateTransaction,
): boolean {
  const needle = normalizeRuleText(criteria.matchValue);
  if (!needle) return false;

  if (criteria.accountFilter) {
    if (normalizeRuleText(tx.account) !== normalizeRuleText(criteria.accountFilter)) {
      return false;
    }
  }

  if (criteria.currencyFilter && tx.amount.currency !== criteria.currencyFilter) {
    return false;
  }

  if (criteria.minAmountMinor !== null || criteria.maxAmountMinor !== null) {
    if (!criteria.currencyFilter || tx.amount.currency !== criteria.currencyFilter) {
      return false;
    }
    const rawMinor = BigInt(tx.amount.minorUnits);
    const absMinor = rawMinor < 0n ? -rawMinor : rawMinor;
    if (criteria.minAmountMinor !== null && absMinor < BigInt(criteria.minAmountMinor)) {
      return false;
    }
    if (criteria.maxAmountMinor !== null && absMinor > BigInt(criteria.maxAmountMinor)) {
      return false;
    }
  }

  const desc = normalizeRuleText(tx.description ?? "");
  const ref = normalizeRuleText(tx.reference ?? "");

  switch (criteria.matchField) {
    case "description":
      return matchesText(desc, needle, criteria.matchOperator);
    case "reference":
      return matchesText(ref, needle, criteria.matchOperator);
    case "description_or_reference":
      return (
        matchesText(desc, needle, criteria.matchOperator) ||
        matchesText(ref, needle, criteria.matchOperator)
      );
  }
}

/**
 * Checks whether a VAT rate can legally be applied on `completedDate` given company VAT settings.
 */
export function isVatApplicableForDate(
  vatSettings: VatSettings | null | undefined,
  completedDate: string,
): boolean {
  if (!vatSettings?.registered) return false;
  if (vatSettings.effectiveFrom && completedDate < vatSettings.effectiveFrom) return false;
  return true;
}

/**
 * Orders rules strictly by `position ASC, createdAt ASC, id ASC` (first active matching rule wins).
 */
export function sortBankRules(rules: readonly BankRule[]): BankRule[] {
  return [...rules].sort(
    (a, b) =>
      a.position - b.position || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
}

/**
 * Finds the first active, valid bank rule matching an expense-eligible transaction.
 * Rules targeting an archived or missing category are skipped.
 */
export function matchBankRuleForTransaction(
  tx: BankRuleCandidateTransaction,
  rules: readonly BankRule[],
  options: {
    activeCategoryIds?: ReadonlySet<string>;
    vatSettings?: VatSettings | null;
  } = {},
): BankRuleMatch | null {
  for (const rule of sortBankRules(rules)) {
    if (!rule.enabled || rule.categoryArchived) continue;
    if (options.activeCategoryIds && !options.activeCategoryIds.has(rule.categoryId)) continue;
    if (!doesBankRuleMatchTransaction(rule, tx)) continue;

    const vatApplicable = isVatApplicableForDate(options.vatSettings, tx.completedDate);
    const hasRuleVat = Boolean(rule.vatRateId);
    return {
      rule,
      transactionId: tx.id,
      effectiveVatRateId: hasRuleVat && vatApplicable ? rule.vatRateId : null,
      vatSkippedForDate: hasRuleVat && !vatApplicable,
    };
  }
  return null;
}

export type BankRuleBatchMatchPlan = {
  matches: Array<{
    transaction: ImportedStatementRow;
    match: BankRuleMatch;
  }>;
  byTransactionId: ReadonlyMap<string, BankRuleMatch>;
  unreviewedCountByRuleId: ReadonlyMap<string, number>;
};

/**
 * Evaluates all unlocked, unreviewed expense-eligible transactions against the company's rules.
 * Used both for inline row hints and for the 1-step "Review matches" batch approval dialog.
 */
export function planBankRuleMatches(
  transactions: readonly ImportedStatementRow[],
  rules: readonly BankRule[],
  categories: readonly ExpenseCategoryChoice[],
  options: {
    lockDate?: string | null;
    vatSettings?: VatSettings | null;
  } = {},
): BankRuleBatchMatchPlan {
  const activeCategoryIds = new Set(categories.map((c) => c.id));
  const sortedRules = sortBankRules(rules);
  const matches: Array<{ transaction: ImportedStatementRow; match: BankRuleMatch }> = [];
  const byTransactionId = new Map<string, BankRuleMatch>();
  const unreviewedCountByRuleId = new Map<string, number>();

  for (const tx of transactions) {
    if (!tx.reviewable) continue;
    if (isDateLocked(tx.completedDate, options.lockDate)) continue;
    const match = matchBankRuleForTransaction(tx, sortedRules, {
      activeCategoryIds,
      vatSettings: options.vatSettings,
    });
    if (!match) continue;
    matches.push({ transaction: tx, match });
    byTransactionId.set(tx.id, match);
    unreviewedCountByRuleId.set(
      match.rule.id,
      (unreviewedCountByRuleId.get(match.rule.id) ?? 0) + 1,
    );
  }

  return { matches, byTransactionId, unreviewedCountByRuleId };
}

export type BankRuleDraftPreview = {
  unreviewedMatches: ImportedStatementRow[];
  pastMatches: ImportedStatementRow[];
};

/**
 * Live preview for the Rule Editor: computes which current unreviewed and already-processed
 * expense-like transactions match the unsaved criteria in real time.
 */
export function previewBankRuleDraft(
  criteria: RuleMatchCriteria,
  transactions: readonly ImportedStatementRow[],
  lockDate?: string | null,
): BankRuleDraftPreview {
  const needle = normalizeRuleText(criteria.matchValue);
  if (!needle) return { unreviewedMatches: [], pastMatches: [] };

  const unreviewedMatches: ImportedStatementRow[] = [];
  const pastMatches: ImportedStatementRow[] = [];

  for (const tx of transactions) {
    // Preview only outgoing expense-eligible or already-approved expense rows (skip incoming credits/exchanges).
    const isExpenseCandidate = tx.reviewable || Boolean(tx.expenseCategory);
    if (!isExpenseCandidate) continue;
    if (!doesBankRuleMatchTransaction(criteria, tx)) continue;
    if (tx.reviewable && !isDateLocked(tx.completedDate, lockDate)) {
      unreviewedMatches.push(tx);
    } else {
      pastMatches.push(tx);
    }
  }

  return { unreviewedMatches, pastMatches };
}
