import {
  createFxRateTable,
  type FxRateInput,
  type FxRateTable,
  tryConvertMoney,
} from "@ambial/core/fx";
import { deserializeMoney } from "@ambial/core/money";
import type { TaxRate } from "@ambial/core/tax";
import type { PersonalExpense } from "./personal-expenses";
import type { Receipt, ReceiptMatchDismissal } from "./receipts";
import type { ImportedStatementRow } from "./statement-import";
import { computeExpenseVat } from "./vat";

export type ReceiptMatchReason =
  | "exact-amount"
  | "fx-amount-estimate"
  | "same-date"
  | "nearby-date"
  | "reference-match"
  | "vendor-match"
  | "previous-vendor-link";

export type ReceiptMatchConfidence = "high" | "medium";

export type ReceiptMatchSuggestion = {
  transaction: ImportedStatementRow;
  score: number;
  confidence: ReceiptMatchConfidence;
  reasons: ReceiptMatchReason[];
  daysApart: number | null;
};

export type TransactionReceiptSuggestion = {
  receipt: Receipt;
  score: number;
  confidence: ReceiptMatchConfidence;
  reasons: ReceiptMatchReason[];
  daysApart: number | null;
};

export type PersonalExpenseReceiptSuggestion = {
  expense: PersonalExpense;
  score: number;
  confidence: ReceiptMatchConfidence;
  reasons: ReceiptMatchReason[];
  daysApart: number | null;
};

export type PlannedReceiptMatch = {
  receipt: Receipt;
  transaction: ImportedStatementRow;
  score: number;
  confidence: ReceiptMatchConfidence;
  reasons: ReceiptMatchReason[];
  daysApart: number | null;
  clear: boolean;
};

export type ReceiptAutoMatchPlan = {
  matches: PlannedReceiptMatch[];
  clearMatches: PlannedReceiptMatch[];
  byReceiptId: ReadonlyMap<string, ReceiptMatchSuggestion[]>;
  byTransactionId: ReadonlyMap<string, TransactionReceiptSuggestion[]>;
};

export type ReceiptMatchingOptions = {
  linkedTransactionIds?: ReadonlySet<string>;
  dismissedPairs?: ReadonlySet<string>;
  fxRates?: readonly FxRateInput[];
  supplierAliases?: ReadonlyMap<string, ReadonlySet<string>>;
};

const MATCH_STOP_WORDS = new Set([
  "ltd",
  "limited",
  "inc",
  "llc",
  "plc",
  "corp",
  "gmbh",
  "sarl",
  "sas",
  "the",
  "and",
  "for",
  "from",
  "invoice",
  "receipt",
  "credit",
  "note",
  "refund",
  "payment",
  "bill",
  "statement",
  "card",
  "transfer",
  "direct",
  "debit",
  "pdf",
  "jpg",
  "jpeg",
  "png",
  "gbp",
  "eur",
  "usd",
  "com",
  "www",
  "paypal",
  "stripe",
  "apple",
  "google",
  "london",
  "online",
  "purchase",
  "faster",
  "bacs",
  "pos",
  "visa",
  "mastercard",
  "contactless",
  "revolut",
  "starling",
  "wise",
  "monzo",
  "bank",
  "fee",
  "charge",
  "gbr",
]);

const INELIGIBLE_TREATMENTS = new Set([
  "dividend",
  "owner-drawings",
  "owner-capital",
  "tax-payment",
  "other-income",
]);

// 3.00% maximum spread when estimating cross-currency card settlement against stored ECB FX rates.
const FX_TOLERANCE_BPS = 300n;
const BPS_DENOMINATOR = 10_000n;
const HIGH_CONFIDENCE_SCORE = 70;
const CLEAR_MARGIN = 15;

export function dismissalKey(receiptId: string, transactionId: string): string {
  return JSON.stringify([receiptId, transactionId]);
}

export function buildDismissalSet(dismissals: readonly ReceiptMatchDismissal[]): Set<string> {
  return new Set(dismissals.map((item) => dismissalKey(item.receiptId, item.transactionId)));
}

function meaningfulTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 3) continue;
    if (/^\d+$/.test(raw)) continue;
    if (MATCH_STOP_WORDS.has(raw)) continue;
    tokens.add(raw);
  }
  return tokens;
}

function normalizeSupplierKey(supplier: string | undefined): string | null {
  if (!supplier) return null;
  const tokens = [...meaningfulTokens(supplier)].sort();
  if (!tokens.length) return null;
  return tokens.join(" ");
}

/**
 * Learns deterministic supplier -> bank-description token aliases from this company's previously
 * linked receipts so recurring vendors with cryptic bank statements (e.g. "AMZN MKTP") match
 * reliably without any external AI service. Tokens shared across multiple distinct suppliers are
 * excluded so generic payment-rail or city words never poison unrelated matches.
 */
export function buildSupplierHistoryAliases(
  receipts: readonly Receipt[],
  transactions: readonly ImportedStatementRow[],
): Map<string, Set<string>> {
  const txById = new Map(transactions.map((tx) => [tx.id, tx]));
  const rawAliases = new Map<string, Set<string>>();
  const tokenSuppliers = new Map<string, Set<string>>();

  for (const receipt of receipts) {
    if (!receipt.transactionId) continue;
    const tx = txById.get(receipt.transactionId);
    if (!tx) continue;
    const supplierKey = normalizeSupplierKey(receipt.extracted?.supplier);
    if (!supplierKey) continue;
    const txTokens = meaningfulTokens(`${tx.description} ${tx.reference}`);
    if (!txTokens.size) continue;
    let known = rawAliases.get(supplierKey);
    if (!known) {
      known = new Set<string>();
      rawAliases.set(supplierKey, known);
    }
    for (const token of txTokens) {
      known.add(token);
      let owners = tokenSuppliers.get(token);
      if (!owners) {
        owners = new Set<string>();
        tokenSuppliers.set(token, owners);
      }
      owners.add(supplierKey);
    }
  }

  const aliases = new Map<string, Set<string>>();
  for (const [supplierKey, tokens] of rawAliases) {
    const distinct = new Set<string>();
    for (const token of tokens) {
      if ((tokenSuppliers.get(token)?.size ?? 0) === 1) {
        distinct.add(token);
      }
    }
    if (distinct.size > 0) aliases.set(supplierKey, distinct);
  }
  return aliases;
}

function absBigInt(value: bigint): bigint {
  return value < 0n ? -value : value;
}

/** Signed day delta: `txIso - receiptIso` (positive means bank settled after receipt date). */
function signedDaysDelta(receiptIso: string, txIso: string): number | null {
  const receiptMs = Date.parse(`${receiptIso}T00:00:00Z`);
  const txMs = Date.parse(`${txIso}T00:00:00Z`);
  if (!Number.isFinite(receiptMs) || !Number.isFinite(txMs)) return null;
  return Math.round((txMs - receiptMs) / 86_400_000);
}

function isEligibleReceiptTarget(tx: ImportedStatementRow, isRefundReceipt: boolean): boolean {
  if (tx.type === "EXCHANGE") return false;
  if (tx.matchedInvoice || tx.matchedStripePayout) return false;
  if (tx.directorLoan || tx.directorLoanRepayment) return false;
  if (tx.treatment && INELIGIBLE_TREATMENTS.has(tx.treatment.kind)) return false;

  const amountMinor = BigInt(tx.amount.minorUnits);
  if (amountMinor === 0n) return false;
  return isRefundReceipt ? amountMinor > 0n : amountMinor < 0n;
}

function safeCreateFxTable(rates: readonly FxRateInput[] | undefined): FxRateTable | null {
  if (!rates || rates.length === 0) return null;
  try {
    return createFxRateTable(rates);
  } catch {
    return null;
  }
}

type PairScore = {
  score: number;
  confidence: ReceiptMatchConfidence;
  reasons: ReceiptMatchReason[];
  daysApart: number | null;
};

function scoreReceiptTransactionPair(
  receipt: Receipt,
  tx: ImportedStatementRow,
  fxTable: FxRateTable | null,
  supplierAliases?: ReadonlyMap<string, ReadonlySet<string>>,
): PairScore | null {
  const extracted = receipt.extracted;
  const isRefund = extracted?.documentKind === "refund";
  if (!isEligibleReceiptTarget(tx, isRefund)) return null;

  const receiptTokens = meaningfulTokens(
    [extracted?.supplier ?? "", receipt.fileName.replace(/\.[a-z0-9]{2,5}$/i, "")].join(" "),
  );
  const receiptTotal = extracted?.total;
  const receiptTotalMinor = receiptTotal ? absBigInt(BigInt(receiptTotal.minorUnits)) : null;
  const receiptRef = extracted?.reference?.toLowerCase();
  const txTokens = meaningfulTokens(`${tx.description} ${tx.reference}`);

  let score = 0;
  const reasons: ReceiptMatchReason[] = [];

  // 1. Exact amount + currency match against settled wallet amount or original foreign currency.
  let exactAmountMatched = false;
  if (receiptTotal && receiptTotalMinor !== null && receiptTotalMinor > 0n) {
    const matchesWallet =
      tx.amount.currency === receiptTotal.currency &&
      absBigInt(BigInt(tx.amount.minorUnits)) === receiptTotalMinor;
    const matchesOriginal =
      tx.originalAmount.currency === receiptTotal.currency &&
      absBigInt(BigInt(tx.originalAmount.minorUnits)) === receiptTotalMinor;
    if (matchesWallet || matchesOriginal) {
      score += 60;
      reasons.push("exact-amount");
      exactAmountMatched = true;
    }
  }

  // 2. Asymmetric date proximity (settlement normally lands 0-7 days on or after receipt date).
  const signedDelta = extracted?.date ? signedDaysDelta(extracted.date, tx.completedDate) : null;
  const daysApart = signedDelta !== null ? Math.abs(signedDelta) : null;
  if (signedDelta !== null && daysApart !== null) {
    if (signedDelta === 0) {
      score += 30;
      reasons.push("same-date");
    } else if (signedDelta > 0 && signedDelta <= 3) {
      score += 24;
      reasons.push("nearby-date");
    } else if (signedDelta < 0 && signedDelta >= -2) {
      score += 20;
      reasons.push("nearby-date");
    } else if (signedDelta > 3 && signedDelta <= 7) {
      score += 14;
      reasons.push("nearby-date");
    } else if (signedDelta === -3) {
      score += 10;
      reasons.push("nearby-date");
    } else if (signedDelta > 7 && signedDelta <= 14) {
      score += 4;
    } else if (signedDelta < -7) {
      // Paying well before an invoice/receipt was issued is usually a different billing cycle.
      score -= 35;
    } else if (signedDelta > 45) {
      score -= 30;
    } else if (signedDelta > 21) {
      score -= 22;
    }
  }

  // 3. Invoice/credit-note reference match in transaction reference or description.
  if (receiptRef && receiptRef.length >= 4) {
    const haystack = `${tx.reference} ${tx.description}`.toLowerCase();
    if (haystack.includes(receiptRef)) {
      score += 25;
      reasons.push("reference-match");
    }
  }

  // 4. Vendor / filename token overlap against bank description & reference.
  if (receiptTokens.size > 0) {
    let overlap = 0;
    for (const token of receiptTokens) {
      if (txTokens.has(token)) overlap += 1;
    }
    if (overlap > 0) {
      score += Math.min(20, overlap * 12);
      reasons.push("vendor-match");
    }
  }

  // 5. Company-specific historical supplier alias match (previously confirmed receipt links).
  const supplierKey = normalizeSupplierKey(extracted?.supplier);
  if (supplierKey && supplierAliases) {
    const knownTxTokens = supplierAliases.get(supplierKey);
    if (knownTxTokens) {
      let aliasHits = 0;
      for (const token of knownTxTokens) {
        if (txTokens.has(token)) aliasHits += 1;
      }
      if (aliasHits > 0) {
        score += 18;
        reasons.push("previous-vendor-link");
      }
    }
  }

  // 6. Cross-currency FX estimate match (exact bigint <= 3% spread, requires corroboration).
  if (
    !exactAmountMatched &&
    fxTable &&
    receiptTotal &&
    receiptTotalMinor !== null &&
    receiptTotalMinor > 0n &&
    receiptTotal.currency !== tx.amount.currency &&
    daysApart !== null &&
    daysApart <= 7 &&
    (reasons.includes("vendor-match") ||
      reasons.includes("reference-match") ||
      reasons.includes("previous-vendor-link"))
  ) {
    const converted = tryConvertMoney(
      fxTable,
      deserializeMoney(receiptTotal),
      tx.amount.currency,
      tx.completedDate,
      { maxAgeDays: 7, pivotCurrencies: ["EUR", "GBP", "USD"] },
    );
    if (converted) {
      const expected = absBigInt(converted.converted.minorUnits);
      const actual = absBigInt(BigInt(tx.amount.minorUnits));
      if (
        expected > 0n &&
        absBigInt(actual - expected) * BPS_DENOMINATOR <= expected * FX_TOLERANCE_BPS
      ) {
        score += 44;
        reasons.push("fx-amount-estimate");
      }
    }
  }

  const hasVendorCorroboration =
    reasons.includes("vendor-match") || reasons.includes("previous-vendor-link");
  const hasMeaningfulSignal =
    reasons.includes("exact-amount") ||
    reasons.includes("fx-amount-estimate") ||
    reasons.includes("reference-match") ||
    (hasVendorCorroboration && (daysApart === null || daysApart <= 14));

  if (score < 30 || !hasMeaningfulSignal) return null;

  return {
    score,
    confidence: score >= HIGH_CONFIDENCE_SCORE ? "high" : "medium",
    reasons,
    daysApart,
  };
}

/**
 * Ranks unlinked bank transactions against a single receipt using deterministic signals only.
 */
export function suggestTransactionsForReceipt(
  receipt: Receipt,
  transactions: readonly ImportedStatementRow[],
  linkedOrOptions: ReadonlySet<string> | ReceiptMatchingOptions = new Set(),
): ReceiptMatchSuggestion[] {
  const options: ReceiptMatchingOptions =
    linkedOrOptions instanceof Set
      ? { linkedTransactionIds: linkedOrOptions }
      : (linkedOrOptions as ReceiptMatchingOptions);
  const linkedTransactionIds = options.linkedTransactionIds ?? new Set<string>();
  const dismissedPairs = options.dismissedPairs;
  const fxTable = safeCreateFxTable(options.fxRates);

  const candidates: ReceiptMatchSuggestion[] = [];
  for (const tx of transactions) {
    if (linkedTransactionIds.has(tx.id)) continue;
    if (dismissedPairs?.has(dismissalKey(receipt.id, tx.id))) continue;
    const scored = scoreReceiptTransactionPair(receipt, tx, fxTable, options.supplierAliases);
    if (scored) candidates.push({ transaction: tx, ...scored });
  }

  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const daysA = a.daysApart ?? 9999;
    const daysB = b.daysApart ?? 9999;
    if (daysA !== daysB) return daysA - daysB;
    return b.transaction.completedDate.localeCompare(a.transaction.completedDate);
  });

  return candidates.slice(0, 3);
}

/**
 * Ranks unmatched receipts against a bank transaction using the same deterministic scoring
 * signals so transaction review can surface matching uploaded receipts for one-click linking.
 */
export function suggestReceiptsForTransaction(
  transaction: ImportedStatementRow,
  receipts: readonly Receipt[],
  options: Omit<ReceiptMatchingOptions, "linkedTransactionIds"> = {},
): TransactionReceiptSuggestion[] {
  const fxTable = safeCreateFxTable(options.fxRates);
  const dismissedPairs = options.dismissedPairs;

  const candidates: TransactionReceiptSuggestion[] = [];
  for (const receipt of receipts) {
    if (receipt.transactionId || receipt.personalExpenseId) continue;
    if (dismissedPairs?.has(dismissalKey(receipt.id, transaction.id))) continue;
    const scored = scoreReceiptTransactionPair(
      receipt,
      transaction,
      fxTable,
      options.supplierAliases,
    );
    if (scored) candidates.push({ receipt, ...scored });
  }

  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const daysA = a.daysApart ?? 9999;
    const daysB = b.daysApart ?? 9999;
    if (daysA !== daysB) return daysA - daysB;
    return b.receipt.uploadedAt.localeCompare(a.receipt.uploadedAt);
  });

  return candidates.slice(0, 3);
}

/**
 * Ranks unlinked, non-reversed personal expenses against an unmatched receipt.
 */
export function suggestPersonalExpensesForReceipt(
  receipt: Receipt,
  personalExpenses: readonly PersonalExpense[],
  linkedPersonalExpenseIds: ReadonlySet<string> = new Set(),
): PersonalExpenseReceiptSuggestion[] {
  if (receipt.transactionId || receipt.personalExpenseId) return [];
  if (receipt.extracted?.documentKind === "refund") return [];

  const extracted = receipt.extracted;
  const receiptTotal = extracted?.total;
  const receiptTotalMinor = receiptTotal ? absBigInt(BigInt(receiptTotal.minorUnits)) : null;
  const receiptTokens = meaningfulTokens(
    [extracted?.supplier ?? "", receipt.fileName.replace(/\.[a-z0-9]{2,5}$/i, "")].join(" "),
  );

  const candidates: PersonalExpenseReceiptSuggestion[] = [];
  for (const expense of personalExpenses) {
    if (expense.reversal || linkedPersonalExpenseIds.has(expense.id)) continue;

    let score = 0;
    const reasons: ReceiptMatchReason[] = [];

    if (
      receiptTotal &&
      receiptTotalMinor !== null &&
      expense.amount.currency === receiptTotal.currency &&
      absBigInt(BigInt(expense.amount.minorUnits)) === receiptTotalMinor
    ) {
      score += 60;
      reasons.push("exact-amount");
    }

    const signedDelta = extracted?.date ? signedDaysDelta(extracted.date, expense.date) : null;
    const daysApart = signedDelta !== null ? Math.abs(signedDelta) : null;
    if (daysApart !== null) {
      if (daysApart === 0) {
        score += 30;
        reasons.push("same-date");
      } else if (daysApart <= 3) {
        score += 22;
        reasons.push("nearby-date");
      } else if (daysApart <= 7) {
        score += 12;
        reasons.push("nearby-date");
      } else if (daysApart <= 14) {
        score += 4;
      } else if (daysApart > 45) {
        score -= 15;
      }
    }

    if (receiptTokens.size > 0) {
      const expenseTokens = meaningfulTokens(`${expense.supplier} ${expense.purpose}`);
      let overlap = 0;
      for (const token of receiptTokens) {
        if (expenseTokens.has(token)) overlap += 1;
      }
      if (overlap > 0) {
        score += Math.min(20, overlap * 12);
        reasons.push("vendor-match");
      }
    }

    const hasMeaningfulSignal =
      reasons.includes("exact-amount") ||
      (reasons.includes("vendor-match") && (daysApart === null || daysApart <= 14));
    if (score < 30 || !hasMeaningfulSignal) continue;

    candidates.push({
      expense,
      score,
      confidence: score >= HIGH_CONFIDENCE_SCORE ? "high" : "medium",
      reasons,
      daysApart,
    });
  }

  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const daysA = a.daysApart ?? 9999;
    const daysB = b.daysApart ?? 9999;
    if (daysA !== daysB) return daysA - daysB;
    return b.expense.date.localeCompare(a.expense.date);
  });

  return candidates.slice(0, 3);
}

/**
 * Solves exact maximum-weight 1-to-1 bipartite matching via the Hungarian algorithm over a
 * non-negative score matrix (row = receipt, col = transaction). Returns assigned col per row
 * (or -1 when no positive-weight assignment exists).
 */
function maxWeightBipartiteMatch(weights: number[][]): number[] {
  const n = weights.length;
  if (n === 0) return [];
  const m = weights[0]?.length ?? 0;
  if (m === 0) return new Array(n).fill(-1);

  const transposed = n > m;
  const rows = transposed ? m : n;
  const cols = transposed ? n : m;
  const getWeight = (r: number, c: number) =>
    transposed ? (weights[c]?.[r] ?? 0) : (weights[r]?.[c] ?? 0);

  // Hungarian algorithm (minimises cost = -weight; padded with dummy zero-weight options via
  // rejecting 0-weight matches after assignment).
  const u = new Array<number>(rows + 1).fill(0);
  const v = new Array<number>(cols + 1).fill(0);
  const p = new Array<number>(cols + 1).fill(0);
  const way = new Array<number>(cols + 1).fill(0);

  for (let i = 1; i <= rows; i += 1) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array<number>(cols + 1).fill(Number.POSITIVE_INFINITY);
    const used = new Array<boolean>(cols + 1).fill(false);

    do {
      used[j0] = true;
      const i0 = p[j0] ?? 0;
      let delta = Number.POSITIVE_INFINITY;
      let j1 = 0;
      for (let j = 1; j <= cols; j += 1) {
        if (used[j]) continue;
        const cur = -getWeight(i0 - 1, j - 1) - (u[i0] ?? 0) - (v[j] ?? 0);
        if (cur < (minv[j] ?? Number.POSITIVE_INFINITY)) {
          minv[j] = cur;
          way[j] = j0;
        }
        const minvj = minv[j] ?? Number.POSITIVE_INFINITY;
        if (minvj < delta) {
          delta = minvj;
          j1 = j;
        }
      }
      for (let j = 0; j <= cols; j += 1) {
        if (used[j]) {
          const pj = p[j] ?? 0;
          u[pj] = (u[pj] ?? 0) + delta;
          v[j] = (v[j] ?? 0) - delta;
        } else {
          minv[j] = (minv[j] ?? 0) - delta;
        }
      }
      j0 = j1;
    } while ((p[j0] ?? 0) !== 0);

    do {
      const j1 = way[j0] ?? 0;
      p[j0] = p[j1] ?? 0;
      j0 = j1;
    } while (j0 !== 0);
  }

  const assignment = new Array<number>(n).fill(-1);
  for (let j = 1; j <= cols; j += 1) {
    const i = p[j] ?? 0;
    if (i === 0) continue;
    const r = transposed ? j - 1 : i - 1;
    const c = transposed ? i - 1 : j - 1;
    if ((weights[r]?.[c] ?? 0) > 0) {
      assignment[r] = c;
    }
  }
  return assignment;
}

/**
 * Computes a global 1-to-1 receipt-to-transaction matching plan across all unmatched receipts
 * and unlinked transactions. Prevents duplicate transaction assignments and marks tied/competing
 * candidates as non-clear so batch review only pre-checks unambiguous high-confidence matches.
 */
export function planReceiptAutoMatches(
  receipts: readonly Receipt[],
  transactions: readonly ImportedStatementRow[],
  options: Omit<ReceiptMatchingOptions, "linkedTransactionIds" | "supplierAliases"> & {
    dismissals?: readonly ReceiptMatchDismissal[];
  } = {},
): ReceiptAutoMatchPlan {
  const linkedTransactionIds = new Set<string>();
  for (const receipt of receipts) {
    if (receipt.transactionId) linkedTransactionIds.add(receipt.transactionId);
  }

  const dismissedPairs =
    options.dismissedPairs ??
    (options.dismissals ? buildDismissalSet(options.dismissals) : undefined);
  const supplierAliases = buildSupplierHistoryAliases(receipts, transactions);
  const fxTable = safeCreateFxTable(options.fxRates);

  const unmatchedReceipts = receipts.filter(
    (receipt) => !receipt.transactionId && !receipt.personalExpenseId,
  );
  const candidateTransactions = transactions.filter((tx) => !linkedTransactionIds.has(tx.id));

  const byReceiptId = new Map<string, ReceiptMatchSuggestion[]>();
  const byTransactionId = new Map<string, TransactionReceiptSuggestion[]>();

  // Score all valid pairs once and index both directions.
  const scoreMap = new Map<string, PairScore>();
  const activeReceiptIds = new Set<string>();
  const activeTxIds = new Set<string>();

  for (const receipt of unmatchedReceipts) {
    const receiptSuggestions: ReceiptMatchSuggestion[] = [];
    for (const tx of candidateTransactions) {
      if (dismissedPairs?.has(dismissalKey(receipt.id, tx.id))) continue;
      const scored = scoreReceiptTransactionPair(receipt, tx, fxTable, supplierAliases);
      if (!scored) continue;
      scoreMap.set(dismissalKey(receipt.id, tx.id), scored);
      activeReceiptIds.add(receipt.id);
      activeTxIds.add(tx.id);
      receiptSuggestions.push({ transaction: tx, ...scored });

      let txList = byTransactionId.get(tx.id);
      if (!txList) {
        txList = [];
        byTransactionId.set(tx.id, txList);
      }
      txList.push({ receipt, ...scored });
    }
    if (receiptSuggestions.length > 0) {
      receiptSuggestions.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        const daysA = a.daysApart ?? 9999;
        const daysB = b.daysApart ?? 9999;
        if (daysA !== daysB) return daysA - daysB;
        return b.transaction.completedDate.localeCompare(a.transaction.completedDate);
      });
      byReceiptId.set(receipt.id, receiptSuggestions.slice(0, 3));
    }
  }

  for (const [txId, list] of byTransactionId) {
    list.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const daysA = a.daysApart ?? 9999;
      const daysB = b.daysApart ?? 9999;
      if (daysA !== daysB) return daysA - daysB;
      return b.receipt.uploadedAt.localeCompare(a.receipt.uploadedAt);
    });
    byTransactionId.set(txId, list.slice(0, 3));
  }

  const activeReceipts = unmatchedReceipts.filter((r) => activeReceiptIds.has(r.id));
  const activeTransactions = candidateTransactions.filter((t) => activeTxIds.has(t.id));

  const weights: number[][] = activeReceipts.map((r) =>
    activeTransactions.map((t) => {
      const scored = scoreMap.get(dismissalKey(r.id, t.id));
      if (!scored) return 0;
      // Convex score^2 weighting ensures a strong match is never displaced by two weak wrong-month
      // pairs while still resolving true global optimums across strong candidates.
      const dateBonus = scored.daysApart !== null ? Math.max(0, 30 - scored.daysApart) : 0;
      return scored.score * scored.score * 100 + dateBonus;
    }),
  );

  const assignment = maxWeightBipartiteMatch(weights);
  const matches: PlannedReceiptMatch[] = [];

  for (let rIdx = 0; rIdx < activeReceipts.length; rIdx += 1) {
    const tIdx = assignment[rIdx] ?? -1;
    if (tIdx < 0) continue;
    const receipt = activeReceipts[rIdx];
    const transaction = activeTransactions[tIdx];
    if (!receipt || !transaction) continue;
    const scored = scoreMap.get(dismissalKey(receipt.id, transaction.id));
    if (!scored) continue;

    // Check separation against runner-ups on BOTH receipt side and transaction side so
    // duplicate/ambiguous ties are never auto-checked in batch review.
    let bestOtherTxScore = 0;
    for (let j = 0; j < activeTransactions.length; j += 1) {
      if (j === tIdx) continue;
      const otherTx = activeTransactions[j];
      if (!otherTx) continue;
      const alt = scoreMap.get(dismissalKey(receipt.id, otherTx.id));
      if (alt && alt.score > bestOtherTxScore) bestOtherTxScore = alt.score;
    }

    let bestOtherReceiptScore = 0;
    for (let i = 0; i < activeReceipts.length; i += 1) {
      if (i === rIdx) continue;
      const otherReceipt = activeReceipts[i];
      if (!otherReceipt) continue;
      const alt = scoreMap.get(dismissalKey(otherReceipt.id, transaction.id));
      if (alt && alt.score > bestOtherReceiptScore) bestOtherReceiptScore = alt.score;
    }

    const clear =
      scored.score >= HIGH_CONFIDENCE_SCORE &&
      scored.score - bestOtherTxScore >= CLEAR_MARGIN &&
      scored.score - bestOtherReceiptScore >= CLEAR_MARGIN;

    matches.push({
      receipt,
      transaction,
      score: scored.score,
      confidence: scored.confidence,
      reasons: scored.reasons,
      daysApart: scored.daysApart,
      clear,
    });
  }

  matches.sort((a, b) => {
    if (a.clear !== b.clear) return a.clear ? -1 : 1;
    if (b.score !== a.score) return b.score - a.score;
    return b.transaction.completedDate.localeCompare(a.transaction.completedDate);
  });

  return {
    matches,
    clearMatches: matches.filter((match) => match.clear),
    byReceiptId,
    byTransactionId,
  };
}

/**
 * Returns true when the top match is high-confidence and clearly separated from the runner-up.
 */
export function hasClearTopMatch(suggestions: readonly { score: number }[]): boolean {
  const first = suggestions[0];
  if (!first || first.score < HIGH_CONFIDENCE_SCORE) return false;
  const second = suggestions[1];
  return !second || first.score - second.score >= CLEAR_MARGIN;
}

/**
 * Suggests a matching VAT rate and supplier description for an unreviewed expense from its
 * linked receipt's extracted VAT/supplier metadata (exact bigint comparison within ±1 minor unit).
 */
export function suggestExpenseHintsFromReceipts(
  row: ImportedStatementRow,
  linkedReceipts: readonly Receipt[],
  vatRates: readonly TaxRate[],
): { vatRateId?: string; description?: string } {
  const supplierReceipt = linkedReceipts.find((item) => item.extracted?.supplier);
  const vatReceipt = linkedReceipts.find((item) => item.extracted?.vat);

  let vatRateId: string | undefined;

  if (vatReceipt?.extracted?.vat && vatRates.length > 0 && row.expenseAmount) {
    const expenseMoney = deserializeMoney(row.expenseAmount);
    const extractedVat = vatReceipt.extracted.vat;
    const extractedTotal = vatReceipt.extracted.total;
    const totalMatchesExpense =
      !extractedTotal ||
      (extractedTotal.currency === expenseMoney.currency &&
        absBigInt(
          absBigInt(BigInt(extractedTotal.minorUnits)) - absBigInt(expenseMoney.minorUnits),
        ) <= 1n);

    if (extractedVat.currency === expenseMoney.currency && totalMatchesExpense) {
      const extractedVatMinor = absBigInt(BigInt(extractedVat.minorUnits));
      let bestRateId: string | undefined;
      let bestDiff: bigint | null = null;

      for (const rate of vatRates) {
        if (rate.treatment === "reverse-charge" || rate.treatment === "outside-scope") continue;
        const computed = computeExpenseVat(expenseMoney, rate);
        const computedVatMinor = BigInt(computed.vatMinorUnits);
        // Never suggest a 0% rate when the receipt explicitly shows non-zero VAT.
        if (extractedVatMinor > 0n && computedVatMinor === 0n) continue;
        const diff = absBigInt(computedVatMinor - extractedVatMinor);
        if (diff <= 1n && (bestDiff === null || diff < bestDiff)) {
          bestDiff = diff;
          bestRateId = rate.id;
          if (diff === 0n) break;
        }
      }
      vatRateId = bestRateId;
    }
  }

  return {
    ...(vatRateId ? { vatRateId } : {}),
    ...(supplierReceipt?.extracted?.supplier
      ? { description: supplierReceipt.extracted.supplier }
      : {}),
  };
}
