import type { Receipt } from "./receipts";
import type { ImportedStatementRow } from "./statement-import";

export type ReceiptMatchReason =
  | "exact-amount"
  | "same-date"
  | "nearby-date"
  | "reference-match"
  | "vendor-match";

export type ReceiptMatchSuggestion = {
  transaction: ImportedStatementRow;
  score: number;
  reasons: ReceiptMatchReason[];
  daysApart: number | null;
};

export type TransactionReceiptSuggestion = {
  receipt: Receipt;
  score: number;
  reasons: ReceiptMatchReason[];
  daysApart: number | null;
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
]);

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

function absMinorUnits(minorUnits: string): bigint {
  const value = BigInt(minorUnits);
  return value < 0n ? -value : value;
}

function daysBetween(firstIso: string, secondIso: string): number | null {
  const a = Date.parse(`${firstIso}T00:00:00Z`);
  const b = Date.parse(`${secondIso}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round(Math.abs(a - b) / 86_400_000);
}

type PairScore = {
  score: number;
  reasons: ReceiptMatchReason[];
  daysApart: number | null;
};

function scoreReceiptTransactionPair(receipt: Receipt, tx: ImportedStatementRow): PairScore | null {
  if (tx.type === "EXCHANGE") return null;

  const extracted = receipt.extracted;
  const receiptTokens = meaningfulTokens(
    [extracted?.supplier ?? "", receipt.fileName.replace(/\.[a-z0-9]{2,5}$/i, "")].join(" "),
  );
  const receiptTotal = extracted?.total;
  const receiptTotalMinor = receiptTotal ? absMinorUnits(receiptTotal.minorUnits) : null;
  const receiptRef = extracted?.reference?.toLowerCase();

  let score = 0;
  const reasons: ReceiptMatchReason[] = [];

  // 1. Exact amount + currency match against either settled wallet amount or original foreign currency.
  if (receiptTotal && receiptTotalMinor !== null) {
    const matchesWallet =
      tx.amount.currency === receiptTotal.currency &&
      absMinorUnits(tx.amount.minorUnits) === receiptTotalMinor;
    const matchesOriginal =
      tx.originalAmount.currency === receiptTotal.currency &&
      absMinorUnits(tx.originalAmount.minorUnits) === receiptTotalMinor;
    if (matchesWallet || matchesOriginal) {
      score += 60;
      reasons.push("exact-amount");
    }
  }

  // 2. Date proximity (bank settlement commonly lands 0-3 days after invoice issue date).
  const daysApart = extracted?.date ? daysBetween(extracted.date, tx.completedDate) : null;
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

  // 3. Invoice/receipt reference match in transaction reference or description.
  if (receiptRef && receiptRef.length >= 4) {
    const haystack = `${tx.reference} ${tx.description}`.toLowerCase();
    if (haystack.includes(receiptRef)) {
      score += 25;
      reasons.push("reference-match");
    }
  }

  // 4. Vendor / filename token overlap against bank description & reference.
  if (receiptTokens.size > 0) {
    const txTokens = meaningfulTokens(`${tx.description} ${tx.reference}`);
    let overlap = 0;
    for (const token of receiptTokens) {
      if (txTokens.has(token)) overlap += 1;
    }
    if (overlap > 0) {
      score += Math.min(20, overlap * 12);
      reasons.push("vendor-match");
    }
  }

  // Require either an exact amount match or strong corroborating signals (never suggest on bare date alone).
  const hasMeaningfulSignal =
    reasons.includes("exact-amount") ||
    reasons.includes("reference-match") ||
    (reasons.includes("vendor-match") && (daysApart === null || daysApart <= 14));

  if (score < 30 || !hasMeaningfulSignal) return null;
  return { score, reasons, daysApart };
}

/**
 * Ranks unlinked bank transactions against a receipt using deterministic signals only:
 * exact amount/currency match (checking both wallet and original currency), date proximity,
 * invoice reference match, and merchant/filename token overlap.
 */
export function suggestTransactionsForReceipt(
  receipt: Receipt,
  transactions: readonly ImportedStatementRow[],
  linkedTransactionIds: ReadonlySet<string> = new Set(),
): ReceiptMatchSuggestion[] {
  const candidates: ReceiptMatchSuggestion[] = [];

  for (const tx of transactions) {
    if (linkedTransactionIds.has(tx.id)) continue;
    const scored = scoreReceiptTransactionPair(receipt, tx);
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
): TransactionReceiptSuggestion[] {
  if (transaction.type === "EXCHANGE") return [];

  const candidates: TransactionReceiptSuggestion[] = [];
  for (const receipt of receipts) {
    if (receipt.transactionId || receipt.personalExpenseId) continue;
    const scored = scoreReceiptTransactionPair(receipt, transaction);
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
 * Returns true when the top match is high-confidence and clearly separated from the runner-up.
 */
export function hasClearTopMatch(suggestions: readonly { score: number }[]): boolean {
  const first = suggestions[0];
  if (!first || first.score < 70) return false;
  const second = suggestions[1];
  return !second || first.score - second.score >= 15;
}
