import type { ExpenseCategoryChoice } from "./expenses";
import type { ImportedStatementRow } from "./statement-import";

export type CategorySuggestion = {
  categoryId: string;
  categoryName: string;
  matchCount: number;
  totalCount: number;
};

/**
 * Normalises a bank statement merchant description into a stable lookup key by stripping
 * dates, card/reference numbers, and punctuation while keeping the core merchant name.
 */
export function normalizeMerchantKey(description: string): string {
  return description
    .toLowerCase()
    .replace(/^(?:card\s+payment\s+to|direct\s+debit\s+to|payment\s+to|to)\s+/i, "")
    .replace(/\b20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\b/g, " ")
    .replace(/\b\d{1,2}[-/.]\d{1,2}[-/.]20\d{2}\b/g, " ")
    .replace(/[*#]\w*\d+\w*/g, " ")
    .replace(/\b\d{4,}\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Builds a per-company merchant -> category suggestion map strictly from the company's own
 * previously approved expenses. Requires >= 60% historical consensus on an active category.
 */
export function buildMerchantCategoryHistory(
  transactions: readonly ImportedStatementRow[],
  activeCategories: readonly ExpenseCategoryChoice[],
): Map<string, CategorySuggestion> {
  const activeById = new Map(activeCategories.map((c) => [c.id, c.name]));
  const counts = new Map<string, Map<string, number>>();

  for (const row of transactions) {
    if (!row.expenseCategory) continue;
    if (!activeById.has(row.expenseCategory)) continue;
    const key = normalizeMerchantKey(row.description);
    if (key.length < 2) continue;

    let byCategory = counts.get(key);
    if (!byCategory) {
      byCategory = new Map();
      counts.set(key, byCategory);
    }
    byCategory.set(row.expenseCategory, (byCategory.get(row.expenseCategory) ?? 0) + 1);
  }

  const suggestions = new Map<string, CategorySuggestion>();
  for (const [key, byCategory] of counts) {
    let totalCount = 0;
    let bestId = "";
    let bestCount = 0;
    let tied = false;

    for (const [categoryId, count] of byCategory) {
      totalCount += count;
      if (count > bestCount) {
        bestId = categoryId;
        bestCount = count;
        tied = false;
      } else if (count === bestCount) {
        tied = true;
      }
    }

    const categoryName = activeById.get(bestId);
    if (!tied && categoryName && bestCount * 5 >= totalCount * 3) {
      suggestions.set(key, {
        categoryId: bestId,
        categoryName,
        matchCount: bestCount,
        totalCount,
      });
    }
  }

  return suggestions;
}

export function suggestCategoryForTransaction(
  row: Pick<ImportedStatementRow, "description" | "expenseCategory">,
  history: ReadonlyMap<string, CategorySuggestion>,
): CategorySuggestion | null {
  if (row.expenseCategory) return null;
  const key = normalizeMerchantKey(row.description);
  if (!key) return null;
  return history.get(key) ?? null;
}

/**
 * Suggests a category for a bulk selection only when at least one row has a match and all
 * matched rows agree on the exact same category.
 */
export function suggestCategoryForSelection(
  rows: readonly Pick<ImportedStatementRow, "description" | "expenseCategory">[],
  history: ReadonlyMap<string, CategorySuggestion>,
): CategorySuggestion | null {
  let agreed: CategorySuggestion | null = null;
  for (const row of rows) {
    const suggestion = suggestCategoryForTransaction(row, history);
    if (!suggestion) continue;
    if (!agreed) {
      agreed = suggestion;
    } else if (agreed.categoryId !== suggestion.categoryId) {
      return null;
    }
  }
  return agreed;
}
