"use client";

import { addMoney, type Currency, deserializeMoney, type Money } from "@ambial/core/money";
import { useRouter } from "next/navigation";
import { useEffect, useId, useState } from "react";
import { changeExpenseCategoriesAction } from "@/app/app/companies/[companyId]/transactions/actions";
import { MoneyAmount } from "@/components/money/money-amount";
import { Button, DetailPanel, Dialog, Feedback, NativeSelect, SummaryList } from "@/components/ui";
import { useCompany, useOptionalShell } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import type { ExpenseCategoryChoice } from "@/lib/expenses";
import { formatDate } from "@/lib/format";
import { isDateLocked } from "@/lib/period-locks";
import type { ImportedStatementRow } from "@/lib/statement-import";
import { cn } from "@/lib/utils";

export function canChangeCategory(row: ImportedStatementRow): boolean {
  return Boolean(
    row.expenseCategory &&
      row.expenseAmount &&
      !row.directorLoanRepayment &&
      row.expenseApprovalGeneration !== undefined,
  );
}

function expenseTotals(rows: ImportedStatementRow[]) {
  const totals = new Map<Currency, Money>();
  for (const row of rows) {
    if (!row.expenseAmount) continue;
    const amount = deserializeMoney(row.expenseAmount);
    const previous = totals.get(amount.currency);
    totals.set(amount.currency, previous ? addMoney(previous, amount) : amount);
  }
  return [...totals.values()];
}

export function CategoryChangeFields({
  categories,
  category,
  onChange,
}: {
  categories: ExpenseCategoryChoice[];
  category: string;
  onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <div className="grid gap-2">
      <label htmlFor={id} className="text-caption font-medium">
        {t("transactions.newCategory")}
      </label>
      <NativeSelect
        id={id}
        value={category}
        onChange={(event) => onChange(event.currentTarget.value)}
      >
        <option value="">{t("transactions.chooseACategory")}</option>
        {categories.map((item) => (
          <option key={item.id} value={item.id}>
            {item.name}
          </option>
        ))}
      </NativeSelect>
      {categories.length > 0 ? (
        <fieldset className="m-0 flex flex-wrap gap-1.5 border-0 p-0 pt-0.5">
          <legend className="sr-only">{t("transactions.quickCategories")}</legend>
          {categories.map((item) => {
            const active = item.id === category;
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={active}
                onClick={() => onChange(item.id)}
                className={cn(
                  "cursor-pointer rounded-full border px-2.5 py-1 text-caption transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
                  active
                    ? "border-primary bg-accent font-medium text-accent-foreground"
                    : "border-border bg-card text-muted-foreground hover:border-muted-foreground/40 hover:bg-subtle hover:text-foreground",
                )}
              >
                {item.name}
              </button>
            );
          })}
        </fieldset>
      ) : (
        <p className="text-caption text-muted-foreground">
          {t("transactions.categoryChangeRequiredHelp")}
        </p>
      )}
    </div>
  );
}

export function BulkCategoryChangeReview({
  rows,
  categories,
  onClose,
  onBack,
  onChanged,
}: {
  rows: ImportedStatementRow[];
  categories: ExpenseCategoryChoice[];
  onClose: () => void;
  onBack: () => void;
  onChanged: (count: number) => void;
}) {
  const { companyId, companyName } = useCompany();
  const [categoryId, setCategoryId] = useState("");
  const [review, setReview] = useState<ExpenseCategoryChoice | null>(null);
  const category = categories.find((item) => item.id === categoryId);
  const totals = expenseTotals(rows);
  const changes = category && rows.some((row) => row.expenseCategory !== category.id);
  return (
    <>
      <DetailPanel
        title={t("transactions.expensesSelected", { count: rows.length })}
        eyebrow={companyName}
        onClose={onClose}
        closeLabel={t("transactions.clearSelection")}
        className="lg:max-h-[calc(100dvh-32px)]"
        footer={
          <>
            <Button
              variant="primary"
              disabled={!changes}
              onClick={() => category && setReview({ ...category })}
            >
              {t("transactions.reviewCategoryChange")}
            </Button>
            <Button className="lg:hidden" onClick={onBack}>
              {t("transactions.backToPayments")}
            </Button>
          </>
        }
      >
        <CategoryChangeFields
          categories={categories}
          category={categoryId}
          onChange={setCategoryId}
        />
        <SummaryList
          items={totals.map((total) => ({
            label: t("transactions.currencyTotal", { currency: total.currency }),
            value: <MoneyAmount value={total} />,
          }))}
        />
        <ul className="mt-4 divide-y divide-border">
          {rows.map((row) => (
            <li key={row.id} className="grid gap-1 py-2 text-caption">
              <span>
                {formatDate(row.completedDate)} · {row.description}
              </span>
              <span>{row.expenseCategoryName ?? t("transactions.categoryUnavailable")}</span>
              {row.expenseAmount && <MoneyAmount value={deserializeMoney(row.expenseAmount)} />}
            </li>
          ))}
        </ul>
        {category && !changes && (
          <p className="mt-3 text-caption text-muted-foreground">
            {t("transactions.categoryChangeSameCategory")}
          </p>
        )}
      </DetailPanel>
      {review && (
        <CategoryChangeDialog
          companyId={companyId}
          companyName={companyName}
          rows={rows}
          category={review}
          onClose={() => setReview(null)}
          onChanged={onChanged}
          onStale={onClose}
        />
      )}
    </>
  );
}

export function CategoryChangeDialog({
  companyId,
  companyName,
  rows: currentRows,
  category: currentCategory,
  onClose,
  onChanged,
  onStale,
}: {
  companyId: string;
  companyName: string;
  rows: ImportedStatementRow[];
  category: ExpenseCategoryChoice;
  onClose: () => void;
  onChanged: (count: number) => void;
  onStale: () => void;
}) {
  const router = useRouter();
  const shell = useOptionalShell();
  const lockDate = shell?.company.lockDate ?? null;
  const [rows] = useState(() => currentRows.map((row) => ({ ...row })));
  const [category] = useState(() => ({ ...currentCategory }));
  const changedCount = rows.filter((row) => row.expenseCategory !== category.id).length;
  const [approvalId] = useState(() => crypto.randomUUID());
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const liveRowsById = new Map(currentRows.map((row) => [row.id, row]));
  const selectionInvalidated =
    rows.length !== currentRows.length ||
    rows.some((row) => {
      const live = liveRowsById.get(row.id);
      return (
        !live ||
        isDateLocked(row.completedDate, lockDate) ||
        isDateLocked(live.completedDate, lockDate) ||
        live.evidenceHash !== row.evidenceHash ||
        live.expenseCategory !== row.expenseCategory ||
        live.expenseCategoryName !== row.expenseCategoryName ||
        live.expenseCategoryRevision !== row.expenseCategoryRevision ||
        live.expenseApprovalGeneration !== row.expenseApprovalGeneration
      );
    });
  const blocked = stale || selectionInvalidated;
  // Once any live refresh invalidates the reviewed rows, keep the dialog permanently stale and
  // clear consent so a delayed older snapshot cannot revive consent or re-enable submission.
  useEffect(() => {
    if (selectionInvalidated) {
      setStale(true);
      setConfirmed(false);
    }
  }, [selectionInvalidated]);
  const totals = expenseTotals(rows);
  async function change() {
    if (!confirmed || pending || blocked || !changedCount) return;
    setPending(true);
    setError("");
    try {
      const result = await changeExpenseCategoriesAction(companyId, {
        approvalId,
        category: category.id,
        categoryName: category.name,
        transactions: rows.map((row) => ({
          transactionId: row.id,
          evidenceHash: row.evidenceHash,
          category: row.expenseCategory ?? "",
          categoryName: row.expenseCategoryName ?? "",
          categoryRevision: row.expenseCategoryRevision ?? 0,
          approvalGeneration: row.expenseApprovalGeneration ?? 0,
        })),
      });
      if ("error" in result) {
        setError(result.error);
        if (result.stale === true) {
          setStale(true);
          setConfirmed(false);
        }
      } else {
        onChanged(changedCount);
        router.refresh();
      }
    } catch {
      setError(t("transactions.categoryChangeUncertain"));
    } finally {
      setPending(false);
    }
  }
  return (
    <Dialog
      title={t("transactions.categoryChangeTitle", { companyName })}
      onClose={() => {
        if (!pending) onClose();
      }}
    >
      <div className="grid gap-4 p-6">
        <p>
          {t("transactions.categoryChangeEffect", {
            companyName,
            category: category.name,
            count: changedCount,
          })}
        </p>
        {changedCount < rows.length && (
          <p className="text-caption text-muted-foreground">
            {t("transactions.categoryChangeUnchanged", {
              count: rows.length - changedCount,
              category: category.name,
            })}
          </p>
        )}
        <section
          aria-label={t("transactions.expenseTotals")}
          className="flex flex-wrap gap-4 text-section"
        >
          {totals.map((total) => (
            <MoneyAmount key={total.currency} value={total} />
          ))}
        </section>
        <ul className="max-h-64 divide-y divide-border overflow-auto">
          {rows.map((row) => (
            <li key={row.id} className="grid gap-1 py-2 text-caption">
              <span>
                {formatDate(row.completedDate)} · {row.description}
              </span>
              {row.expenseAmount && <MoneyAmount value={deserializeMoney(row.expenseAmount)} />}
              <span>
                {t("transactions.categoryChangeFromTo", {
                  from: row.expenseCategoryName ?? t("transactions.categoryUnavailable"),
                  to: category.name,
                })}
              </span>
            </li>
          ))}
        </ul>
        {(selectionInvalidated || (stale && !error)) && (
          <Feedback tone="warning" title={t("transactions.selectionStale")} />
        )}
        <label className="flex items-start gap-2 text-body">
          <input
            type="checkbox"
            className="mt-1 accent-foreground"
            checked={confirmed}
            disabled={pending || blocked}
            onChange={(event) => setConfirmed(event.currentTarget.checked)}
          />
          {t("transactions.categoryChangeConsent", { companyName })}
        </label>
        {error && (
          <Feedback tone="danger" title={t("transactions.categoryChangeNotConfirmed")}>
            <p>{error}</p>
            <Button
              size="sm"
              onClick={() => {
                onStale();
                router.refresh();
              }}
            >
              {t("transactions.reloadTransactions")}
            </Button>
          </Feedback>
        )}
        <div className="flex justify-end gap-2">
          <Button disabled={pending} onClick={onClose}>
            {t("transactions.keepReviewing")}
          </Button>
          {!stale && (
            <Button
              variant="primary"
              loading={pending}
              disabled={!confirmed || pending || blocked || !changedCount}
              onClick={change}
            >
              {t("transactions.changeCategory")}
            </Button>
          )}
        </div>
      </div>
    </Dialog>
  );
}
