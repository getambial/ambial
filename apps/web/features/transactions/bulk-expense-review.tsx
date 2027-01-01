"use client";

import { t } from "@/i18n";
import { rich } from "@/i18n/rich";

import { addMoney, type Currency, deserializeMoney, type Money } from "@ambial/core/money";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { approveExpensesAction } from "@/app/app/companies/[companyId]/transactions/actions";
import { MoneyAmount } from "@/components/money/money-amount";
import { Button, DetailPanel, Dialog, Feedback, SummaryList } from "@/components/ui";
import { useCompany, useShell } from "@/features/shell/shell-context";
import type { CategorySuggestion } from "@/lib/category-suggestions";
import { canRecordVatOn, isActionAllowed } from "@/lib/company-capabilities";
import { isDateLocked } from "@/lib/period-locks";
import type { ExpenseCategoryChoice, RecordExpensesInput } from "@/lib/expenses";
import { formatDate } from "@/lib/format";
import type { ImportedStatementRow } from "@/lib/statement-import";
import { getCountryVatRates } from "@/lib/vat";

import { ExpenseReviewFields } from "./expense-review-fields";

type Review = { input: RecordExpensesInput; rows: ImportedStatementRow[]; totals: Money[] };

export function BulkExpenseReview({
  rows,
  categories,
  suggestedCategory = null,
  onRecorded,
  onClose,
  onBack,
}: {
  rows: ImportedStatementRow[];
  categories: ExpenseCategoryChoice[];
  suggestedCategory?: CategorySuggestion | null;
  onRecorded: (count: number) => void;
  onClose: () => void;
  onBack: () => void;
}) {
  const { companyId, companyName } = useCompany();
  const { company, capabilities } = useShell();
  const router = useRouter();
  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(null);
  const categoryId = selectedCategoryId ?? suggestedCategory?.categoryId ?? "";
  const [vatRateId, setVatRateId] = useState("");
  const [description, setDescription] = useState("");
  const [review, setReview] = useState<Review | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const category = categories.find((item) => item.id === categoryId);
  const hasIneligibleVatDates =
    isActionAllowed(capabilities.vat.record) &&
    rows.some((row) => !canRecordVatOn(company, row.completedDate, capabilities.role));
  const canApplyVatToAll = isActionAllowed(capabilities.vat.record) && !hasIneligibleVatDates;
  const vatRates = canApplyVatToAll ? getCountryVatRates(company.businessProfile?.countryCode) : [];
  useEffect(() => {
    if (hasIneligibleVatDates && vatRateId) {
      setVatRateId("");
    }
  }, [hasIneligibleVatDates, vatRateId]);
  const selectedVatRate = vatRates.find((rate) => rate.id === vatRateId);

  const totals = selectionTotals(rows);
  function openReview() {
    if (!category || !totals || !rows.length) return;
    setConfirmed(false);
    setError("");
    setReview({
      rows,
      totals,
      input: {
        approvalId: crypto.randomUUID(),
        category: category.id,
        categoryName: category.name,
        expenseDescription: description.trim() || undefined,
        ...(selectedVatRate ? { vatRateId: selectedVatRate.id } : {}),
        transactions: rows.map((row) => ({
          transactionId: row.id,
          evidenceHash: row.evidenceHash,
        })),
      },
    });
  }

  const lockDate = company.lockDate ?? null;
  const liveRowIds = new Set(rows.map((row) => row.id));
  const reviewInvalidated = Boolean(
    review &&
      (review.rows.some((row) => isDateLocked(row.completedDate, lockDate)) ||
        review.rows.length !== rows.length ||
        review.rows.some((row) => !liveRowIds.has(row.id))),
  );

  async function record() {
    if (!review || !confirmed || pending || reviewInvalidated) return;
    setPending(true);
    setError("");
    try {
      const result = await approveExpensesAction(companyId, review.input);
      if ("error" in result) setError(result.error);
      else {
        setReview(null);
        onRecorded(review.rows.length);
        router.refresh();
      }
    } catch {
      setError(t("transactions.bulkApprovalUncertain"));
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      <DetailPanel
        title={t("transactions.paymentsSelected", { count: rows.length })}
        eyebrow={companyName}
        onClose={onClose}
        closeLabel={t("transactions.clearSelectedPayments")}
        className="lg:max-h-[calc(100dvh-32px)]"
        footer={
          <>
            <Button variant="primary" disabled={!category || !totals} onClick={openReview}>
              {t("transactions.reviewExpenses", { count: rows.length })}
            </Button>
            <Button className="lg:hidden" onClick={onBack}>
              {t("transactions.backToPayments")}
            </Button>
          </>
        }
      >
        <div className="grid gap-5">
          <ExpenseReviewFields
            categories={categories}
            category={categoryId}
            onCategoryChange={setSelectedCategoryId}
            suggestionHint={
              suggestedCategory && categoryId === suggestedCategory.categoryId
                ? t("transactions.suggestedFromHistory", { count: suggestedCategory.matchCount })
                : undefined
            }
            description={description}
            onDescriptionChange={setDescription}
            vatRates={vatRates}
            vatRateId={vatRateId}
            onVatRateChange={setVatRateId}
          />
          {hasIneligibleVatDates && (
            <Feedback tone="info" title={t("transactions.bulkMixedVatDatesNotice")} />
          )}
          {!totals && <Feedback tone="danger" title={t("transactions.selectionStale")} />}
          <SummaryList
            items={(totals ?? []).map((total) => ({
              label: t("transactions.currencyTotal", { currency: total.currency }),
              value: <MoneyAmount value={total} />,
            }))}
          />
          {error && !review && <Feedback tone="danger" title={error} />}
        </div>
      </DetailPanel>
      {review && (
        <Dialog
          title={t("transactions.recordExpensesTitle", { count: review.rows.length, companyName })}
          onClose={() => {
            if (!pending) setReview(null);
          }}
        >
          <div className="grid gap-4 p-6">
            <p>
              {selectedVatRate
                ? rich("transactions.bulkExpenseVatEffect", {
                    category: <strong>{review.input.categoryName}</strong>,
                    vatRate: <strong>{selectedVatRate.name}</strong>,
                  })
                : rich("transactions.bulkExpenseEffect", {
                    category: <strong>{review.input.categoryName}</strong>,
                  })}
            </p>
            {review.input.expenseDescription && <p>{review.input.expenseDescription}</p>}
            <section
              aria-label={t("transactions.expenseTotals")}
              className="flex flex-wrap gap-4 text-section"
            >
              {review.totals.map((total) => (
                <MoneyAmount key={total.currency} value={total} />
              ))}
            </section>
            <details>
              <summary className="cursor-pointer text-body">
                {t("transactions.selectedPayments", { count: review.rows.length })}
              </summary>
              <ul className="max-h-48 divide-y divide-border overflow-auto">
                {review.rows.map((row) => (
                  <li key={row.id} className="flex justify-between gap-3 py-2 text-caption">
                    <span>
                      {formatDate(row.completedDate)} · {row.description}
                    </span>
                    <MoneyAmount value={deserializeMoney(row.amount)} />
                  </li>
                ))}
              </ul>
            </details>
            {reviewInvalidated && (
              <Feedback tone="warning" title={t("transactions.selectionStale")} />
            )}
            <label className="flex items-start gap-2 text-body">
              <input
                type="checkbox"
                checked={confirmed}
                disabled={pending || reviewInvalidated}
                className="mt-1 accent-foreground"
                onChange={(e) => setConfirmed(e.currentTarget.checked)}
              />
              {t("transactions.approveBulkExpenses", { companyName })}
            </label>
            {error && (
              <Feedback tone="danger" title={t("transactions.expensesNotConfirmed")}>
                <p>{error}</p>
                <Button
                  size="sm"
                  onClick={() => {
                    setReview(null);
                    router.refresh();
                  }}
                >
                  {t("transactions.reloadTransactions")}
                </Button>
              </Feedback>
            )}
            <div className="flex justify-end gap-2">
              <Button disabled={pending} onClick={() => setReview(null)}>
                {t("transactions.keepReviewing")}
              </Button>
              <Button
                variant="primary"
                loading={pending}
                disabled={!confirmed || pending || reviewInvalidated}
                onClick={record}
              >
                {t("transactions.recordExpenses", { count: review.rows.length })}
              </Button>
            </div>
          </div>
        </Dialog>
      )}
    </>
  );
}

function selectionTotals(rows: ImportedStatementRow[]) {
  const sums = new Map<Currency, Money>();
  for (const row of rows) {
    const expense =
      row.reviewable && row.expenseAmount ? deserializeMoney(row.expenseAmount) : null;
    if (!expense) return null;
    const previous = sums.get(expense.currency);
    sums.set(expense.currency, previous ? addMoney(previous, expense) : expense);
  }
  return Array.from(sums.values());
}
