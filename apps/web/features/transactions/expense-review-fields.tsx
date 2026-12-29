import { useId } from "react";
import { NativeSelect, TextField } from "@/components/ui";
import { t } from "@/i18n";
import { type ExpenseCategoryChoice, MAX_EXPENSE_DESCRIPTION_LENGTH } from "@/lib/expenses";
import { cn } from "@/lib/utils";

export function ExpenseReviewFields({
  categories,
  category,
  onCategoryChange,
  description,
  onDescriptionChange,
}: {
  categories: ExpenseCategoryChoice[];
  category: string;
  onCategoryChange: (value: string) => void;
  description: string;
  onDescriptionChange: (value: string) => void;
}) {
  const id = useId();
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
      </div>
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
