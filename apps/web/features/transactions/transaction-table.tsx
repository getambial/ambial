"use client";

import { deserializeMoney } from "@ambial/core/money";
import { type ReactNode, useId, useRef, useState } from "react";
import { formatMoney } from "@/components/money/format-money";
import { MoneyAmount } from "@/components/money/money-amount";
import {
  Badge,
  Button,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableRowLink,
  useDetailPanelReveal,
} from "@/components/ui";
import { useShell } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import type { BankRuleMatch } from "@/lib/bank-rules";
import { hasCompanyPermission, isActionAllowed } from "@/lib/company-capabilities";
import { isDateLocked } from "@/lib/period-locks";
import { type CategorySuggestion, suggestCategoryForSelection } from "@/lib/category-suggestions";
import type { ExpenseCategoryChoice } from "@/lib/expenses";
import { formatDate } from "@/lib/format";
import type { ImportedStatementRow } from "@/lib/statement-import";
import { cn } from "@/lib/utils";
import { BulkDepositReview } from "./bulk-deposit-review";
import { BulkExpenseReview } from "./bulk-expense-review";
import { BulkCategoryChangeReview, canChangeCategory } from "./category-change-review";
import { statementTypeLabels } from "./imported-transaction-detail";
import { canReviewExpense } from "./review-eligibility";
import { transactionStatus, transactionStatusLabel } from "./transaction-status";

export function TransactionTable({
  rows,
  review,
  selected,
  hrefFor,
  detail,
  dismissDetail,
  categories,
  categoryHistory,
  receiptReadyIds,
  ruleMatchesByTxId,
  onRecorded,
  onDepositsRecorded,
  onCategoriesChanged,
}: {
  rows: ImportedStatementRow[];
  review: boolean;
  selected?: ImportedStatementRow;
  hrefFor: (row: ImportedStatementRow) => string;
  detail?: ReactNode;
  dismissDetail: () => void;
  categories: ExpenseCategoryChoice[];
  categoryHistory?: ReadonlyMap<string, CategorySuggestion>;
  receiptReadyIds?: ReadonlySet<string>;
  ruleMatchesByTxId?: ReadonlyMap<string, BankRuleMatch>;
  onRecorded: (count: number) => void;
  onDepositsRecorded?: (count: number) => void;
  onCategoriesChanged?: (count: number) => void;
}) {
  const id = useId();
  const [checked, setChecked] = useState(new Set<string>());
  const lastToggledRef = useRef<string | null>(null);
  const shiftKeyRef = useRef(false);
  const { company, capabilities } = useShell();
  const canWriteBooks = hasCompanyPermission(capabilities.role, "bookkeeping.write");
  const unlocked = (row: ImportedStatementRow) =>
    !isDateLocked(row.completedDate, company.lockDate);
  const expenses =
    canWriteBooks && review ? rows.filter((row) => unlocked(row) && canReviewExpense(row)) : [];
  const deposits =
    canWriteBooks && isActionAllowed(capabilities.directorLoans.create)
      ? rows.filter((row) => unlocked(row) && canReviewDeposit(row))
      : [];
  const approvedExpenses =
    !canWriteBooks || review ? [] : rows.filter((row) => unlocked(row) && canChangeCategory(row));
  const categorySelection = approvedExpenses.some((row) => checked.has(row.id));
  const depositSelection = deposits.some((row) => checked.has(row.id));
  const eligible = categorySelection ? approvedExpenses : depositSelection ? deposits : expenses;
  const selectionEnabled =
    canWriteBooks && (review || deposits.length > 0 || approvedExpenses.length > 0);
  const selectedRows = eligible.filter((row) => checked.has(row.id));
  const all = eligible.length > 0 && selectedRows.length === eligible.length;
  const bulk = selectedRows.length > 0;
  const [mobileReview, setMobileReview] = useState(false);
  const hasPanel = bulk || Boolean(selected);
  const { panelRef, rememberListPosition } = useDetailPanelReveal(
    bulk ? (mobileReview ? "bulk" : undefined) : selected?.id,
  );
  function changeSelection(next: Set<string>) {
    if (selected) dismissDetail();
    if (!next.size) {
      setMobileReview(false);
      lastToggledRef.current = null;
    }
    setChecked(next);
  }
  function toggleRow(rowId: string, on: boolean, shiftKey = false) {
    const group = bulk
      ? eligible
      : expenses.some((item) => item.id === rowId)
        ? expenses
        : deposits.some((item) => item.id === rowId)
          ? deposits
          : approvedExpenses;
    const next = new Set(checked);
    const anchor = lastToggledRef.current;
    if (shiftKey && anchor) {
      const start = group.findIndex((item) => item.id === anchor);
      const end = group.findIndex((item) => item.id === rowId);
      if (start !== -1 && end !== -1) {
        const [from, to] = start < end ? [start, end] : [end, start];
        for (let index = from; index <= to; index += 1) {
          const item = group[index];
          if (!item) continue;
          if (on) next.add(item.id);
          else next.delete(item.id);
        }
        lastToggledRef.current = rowId;
        changeSelection(next);
        return;
      }
    }
    if (on) next.add(rowId);
    else next.delete(rowId);
    lastToggledRef.current = rowId;
    changeSelection(next);
  }
  return (
    <div
      className={cn(
        "grid items-start gap-5",
        hasPanel && "lg:grid-cols-[minmax(0,1fr)_minmax(360px,420px)]",
      )}
    >
      <div className={cn("min-w-0", (bulk ? mobileReview : selected) && "max-lg:hidden")}>
        {selectionEnabled &&
          (expenses.length > 0 || deposits.length > 0 || approvedExpenses.length > 0) && (
            <div className="mb-3 grid gap-2 rounded-lg border border-border bg-subtle/60 px-3.5 py-2.5">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
                {[
                  { rows: expenses, kind: "expense" },
                  { rows: deposits, kind: "deposit" },
                  { rows: approvedExpenses, kind: "category" },
                ]
                  .filter((group) => group.rows.length > 0)
                  .map((group) => (
                    <label
                      key={group.kind}
                      className="inline-flex cursor-pointer items-center gap-2 text-body"
                    >
                      <input
                        type="checkbox"
                        className="size-4 accent-foreground"
                        checked={all && group.rows === eligible}
                        disabled={bulk && group.rows !== eligible}
                        ref={(element) => {
                          if (element)
                            element.indeterminate = bulk && group.rows === eligible && !all;
                        }}
                        onChange={(event) =>
                          changeSelection(
                            new Set(
                              event.currentTarget.checked ? group.rows.map((row) => row.id) : [],
                            ),
                          )
                        }
                      />
                      {t(
                        group.kind === "category"
                          ? "transactions.selectApprovedExpenses"
                          : group.kind === "deposit"
                            ? "bulkDeposits.selectMatchingDeposits"
                            : deposits.length > 0
                              ? "bulkDeposits.selectMatchingExpenses"
                              : "transactions.selectMatchingPayments",
                        { count: group.rows.length },
                      )}
                    </label>
                  ))}
                {!bulk && expenses.length > 0 && deposits.length > 0 ? (
                  <span className="text-caption text-muted-foreground">
                    {t("bulkDeposits.selectionHelp")}
                  </span>
                ) : null}
              </div>
              {selectedRows.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone="accent">
                      {t("transactions.selectionCount", { count: selectedRows.length })}
                    </Badge>
                    <span className="text-caption text-muted-foreground">
                      {t("transactions.shiftSelectHint")}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button size="xs" variant="ghost" onClick={() => changeSelection(new Set())}>
                      {t("transactions.clearSelection")}
                    </Button>
                    <Button
                      size="sm"
                      variant="primary"
                      className="lg:hidden"
                      onClick={() => {
                        rememberListPosition();
                        setMobileReview(true);
                      }}
                    >
                      {t("transactions.viewSelection")}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
        <div className="rounded-lg border border-border">
          <Table
            aria-label={
              review ? t("transactions.transactionsToReview") : t("transactions.allTransactions")
            }
          >
            <TableHeader>
              <TableRow>
                {selectionEnabled && (
                  <TableHead className="w-8 pr-0">
                    <span className="sr-only">{t("transactions.selectPayments")}</span>
                  </TableHead>
                )}
                <TableHead className="w-[104px] max-sm:hidden">{t("transactions.date")}</TableHead>
                <TableHead>{t("transactions.description")}</TableHead>
                <TableHead className={cn("max-md:hidden", hasPanel && "lg:max-2xl:hidden")}>
                  {t("transactions.account")}
                </TableHead>
                <TableHead align="end">{t("transactions.amount")}</TableHead>
                <TableHead className="max-sm:hidden">{t("transactions.status")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => {
                const ruleMatch = ruleMatchesByTxId?.get(row.id);
                return (
                  <TableRow
                    key={row.id}
                    interactive
                    selected={bulk ? checked.has(row.id) : row.id === selected?.id}
                  >
                    {selectionEnabled && (
                      <TableCell className="w-8 pr-0">
                        {((review && canReviewExpense(row)) ||
                          deposits.some((item) => item.id === row.id) ||
                          approvedExpenses.some((item) => item.id === row.id)) && (
                          <input
                            type="checkbox"
                            id={`${id}-${row.id}`}
                            className="relative z-10 size-4 accent-foreground"
                            aria-label={t("transactions.selectPayment", {
                              description: row.description,
                              date: formatDate(row.completedDate),
                              amount: formatMoney(deserializeMoney(row.amount)),
                            })}
                            disabled={bulk && !eligible.some((item) => item.id === row.id)}
                            checked={checked.has(row.id)}
                            onMouseDown={(event) => {
                              shiftKeyRef.current = event.shiftKey;
                            }}
                            onChange={(event) => {
                              const shift = shiftKeyRef.current;
                              shiftKeyRef.current = false;
                              toggleRow(row.id, event.currentTarget.checked, shift);
                            }}
                          />
                        )}
                      </TableCell>
                    )}
                    <TableCell className="whitespace-nowrap text-muted-foreground max-sm:hidden">
                      {formatDate(row.completedDate)}
                    </TableCell>
                    <TableCell className="min-w-0 [overflow-wrap:anywhere]">
                      {bulk && !eligible.some((item) => item.id === row.id) ? (
                        <span className="font-medium">{row.description}</span>
                      ) : bulk ? (
                        <label
                          htmlFor={`${id}-${row.id}`}
                          onMouseDown={(event) => {
                            shiftKeyRef.current = event.shiftKey;
                          }}
                          className="cursor-pointer font-medium text-foreground after:absolute after:inset-0"
                        >
                          {row.description}
                        </label>
                      ) : (
                        <TableRowLink
                          href={hrefFor(row)}
                          scroll={false}
                          current={row.id === selected?.id}
                          onClick={rememberListPosition}
                        >
                          {row.description}
                        </TableRowLink>
                      )}
                      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-caption text-muted-foreground">
                        <span className="sm:hidden">{formatDate(row.completedDate)} ·</span>
                        <span>{statementTypeLabels[row.type] ?? row.type}</span>
                        <span className={cn("md:hidden", hasPanel && "lg:max-2xl:inline")}>
                          · {row.amount.currency}
                        </span>
                        <span className="sm:hidden">· {transactionStatusLabel(row)}</span>
                        {receiptReadyIds?.has(row.id) && (
                          <Badge tone="accent">{t("transactions.receiptReadyBadge")}</Badge>
                        )}
                        {ruleMatch && (
                          <Badge tone="neutral">
                            {t("transactions.bankRuleRowBadge", {
                              category: ruleMatch.rule.categoryName,
                            })}
                          </Badge>
                        )}
                      </div>
                    </TableCell>
                    <TableCell
                      className={cn(
                        "whitespace-nowrap text-muted-foreground max-md:hidden",
                        hasPanel && "lg:max-2xl:hidden",
                      )}
                    >
                      {new RegExp(`\\b${row.amount.currency}\\b`, "i").test(row.account)
                        ? row.account
                        : `${row.account} · ${row.amount.currency}`}
                    </TableCell>
                    <TableCell align="end">
                      {BigInt(row.amount.minorUnits) > 0n ? "+" : ""}
                      <MoneyAmount value={deserializeMoney(row.amount)} />
                    </TableCell>
                    <TableCell className="max-sm:hidden">
                      {transactionStatus(row) === "unclassified" ? (
                        <Badge tone="warning">{transactionStatusLabel(row)}</Badge>
                      ) : (
                        <span className="text-caption text-muted-foreground">
                          {transactionStatusLabel(row)}
                        </span>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      </div>
      {hasPanel && (
        <div
          ref={panelRef}
          className={cn("scroll-mt-4 lg:sticky lg:top-4", bulk && !mobileReview && "max-lg:hidden")}
        >
          {bulk && categorySelection ? (
            <BulkCategoryChangeReview
              rows={selectedRows}
              categories={categories}
              onClose={() => changeSelection(new Set())}
              onBack={() => setMobileReview(false)}
              onChanged={(count) => {
                changeSelection(new Set());
                onCategoriesChanged?.(count);
              }}
            />
          ) : bulk && depositSelection ? (
            <BulkDepositReview
              rows={selectedRows}
              onClose={() => changeSelection(new Set())}
              onBack={() => setMobileReview(false)}
              onRecorded={(count) => {
                changeSelection(new Set());
                onDepositsRecorded?.(count);
              }}
            />
          ) : bulk ? (
            <BulkExpenseReview
              rows={selectedRows}
              categories={categories}
              suggestedCategory={
                categoryHistory ? suggestCategoryForSelection(selectedRows, categoryHistory) : null
              }
              onClose={() => changeSelection(new Set())}
              onBack={() => setMobileReview(false)}
              onRecorded={(count) => {
                changeSelection(new Set());
                onRecorded(count);
              }}
            />
          ) : (
            detail
          )}
        </div>
      )}
    </div>
  );
}

function canReviewDeposit(row: ImportedStatementRow): boolean {
  return (
    row.paymentEligible === true &&
    !row.directorLoan &&
    !row.matchedInvoice &&
    BigInt(row.amount.minorUnits) > 0n
  );
}
