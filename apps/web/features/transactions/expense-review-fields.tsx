import type { Money } from "@ambial/core/money";
import type { TaxRate } from "@ambial/core/tax";
import { useId } from "react";
import { MoneyAmount } from "@/components/money/money-amount";
import { NativeSelect, TextField } from "@/components/ui";
import { t } from "@/i18n";
import { rich } from "@/i18n/rich";
import { type ExpenseCategoryChoice, MAX_EXPENSE_DESCRIPTION_LENGTH } from "@/lib/expenses";
import { cn } from "@/lib/utils";
import { computeExpenseVat } from "@/lib/vat";

export function ExpenseReviewFields({
  categories,
  category,
  onCategoryChange,
  suggestionHint,
  description,
  onDescriptionChange,
  vatRates = [],
  vatRateId = "",
  onVatRateChange,
  amount,
}: {
  categories: ExpenseCategoryChoice[];
  category: string;
  onCategoryChange: (value: string) => void;
  suggestionHint?: string;
  description: string;
  onDescriptionChange: (value: string) => void;
  vatRates?: readonly TaxRate[];
  vatRateId?: string;
  onVatRateChange?: (value: string) => void;
  amount?: Money | null;
}) {
  const id = useId();
  const selectedRate = vatRates.find((rate) => rate.id === vatRateId);
  const vatPreview = selectedRate && amount ? computeExpenseVat(amount, selectedRate) : null;
  return (
    <>
      <div className="grid gap-2">
        <label htmlFor={id} className="text-caption font-medium">
          {t("transactions.expenseCategory")}
        </label>
        <NativeSelect
          id={id}
          value={category}
          onChange={(event) => {
            onCategoryChange(event.currentTarget.value);
          }}
        >
          <option value="">{t("transactions.chooseACategory")}</option>
          {categories.map(({ id, name }) => (
            <option key={id} value={id}>
              {name}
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
                  onClick={() => onCategoryChange(item.id)}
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
            {t("transactions.categoryRequiredHelp")}
          </p>
        )}
        {suggestionHint && <p className="text-caption text-muted-foreground">{suggestionHint}</p>}
      </div>
      {vatRates.length > 0 && onVatRateChange ? (
        <div className="grid gap-1.5">
          <label htmlFor={`${id}-vat-rate`} className="text-caption font-medium">
            {t("transactions.vatRate")}
          </label>
          <NativeSelect
            id={`${id}-vat-rate`}
            value={vatRateId}
            onChange={(event) => onVatRateChange(event.currentTarget.value)}
          >
            <option value="">{t("transactions.chooseVatRate")}</option>
            {vatRates.map((rate) => (
              <option key={rate.id} value={rate.id}>
                {rate.name}
              </option>
            ))}
          </NativeSelect>
          {vatPreview && amount ? (
            <p className="text-caption text-muted-foreground tabular-nums">
              {selectedRate?.treatment === "reverse-charge"
                ? rich("transactions.vatReverseChargePreview", {
                    net: (
                      <MoneyAmount
                        value={{
                          currency: amount.currency,
                          minorUnits: BigInt(vatPreview.netMinorUnits),
                        }}
                      />
                    ),
                    vat: (
                      <MoneyAmount
                        value={{
                          currency: amount.currency,
                          minorUnits: BigInt(vatPreview.reverseChargeVatMinorUnits),
                        }}
                      />
                    ),
                  })
                : rich("transactions.vatBreakdownPreview", {
                    net: (
                      <MoneyAmount
                        value={{
                          currency: amount.currency,
                          minorUnits: BigInt(vatPreview.netMinorUnits),
                        }}
                      />
                    ),
                    vat: (
                      <MoneyAmount
                        value={{
                          currency: amount.currency,
                          minorUnits: BigInt(vatPreview.vatMinorUnits),
                        }}
                      />
                    ),
                  })}
            </p>
          ) : null}
        </div>
      ) : null}
      <TextField
        id={`${id}-description`}
        label={t("transactions.descriptionOptional")}
        placeholder={t("transactions.whatWasThisExpenseFor")}
        maxLength={MAX_EXPENSE_DESCRIPTION_LENGTH}
        value={description}
        onChange={(event) => onDescriptionChange(event.currentTarget.value)}
      />
    </>
  );
}
