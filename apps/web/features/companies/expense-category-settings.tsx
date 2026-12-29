"use client";

import { t } from "@/i18n";

import { useId, useState } from "react";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  CardTitle,
  NativeSelect,
  TextField,
} from "@/components/ui";
import { categoryGroups, type CompanyExpenseCategory } from "@/lib/categories";

export function ExpenseCategorySettings({
  items,
  onChange,
}: {
  items: CompanyExpenseCategory[];
  onChange: (items: CompanyExpenseCategory[]) => void;
}) {
  const prefix = useId();
  const [editing, setEditing] = useState<string | null>(null);
  function update(id: string, patch: Partial<CompanyExpenseCategory>) {
    onChange(items.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  }
  function add() {
    const id = crypto.randomUUID();
    onChange([...items, { id, name: "", description: "", group: "other", archived: false }]);
    setEditing(id);
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("company.expenseCategories")}</CardTitle>
        <Button type="button" size="sm" onClick={add}>
          {t("company.addCategory")}
        </Button>
      </CardHeader>
      <ul className="m-0 list-none divide-y divide-border/70 px-5">
        {items.map((item) => (
          <li key={item.id} className="py-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className="break-words text-body font-medium">
                  {item.name || t("company.newCategory")}
                </span>
                {item.archived && <Badge>{t("company.archived")}</Badge>}
              </div>
              <div className="flex gap-1">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  aria-label={t("company.editCategory", {
                    name: item.name || t("company.newCategoryLower"),
                  })}
                  aria-expanded={editing === item.id}
                  onClick={() => setEditing(editing === item.id ? null : item.id)}
                >
                  {t("company.edit")}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  aria-label={t(
                    item.archived ? "company.restoreCategory" : "company.archiveCategory",
                    { name: item.name || t("company.newCategoryLower") },
                  )}
                  onClick={() => {
                    update(item.id, { archived: !item.archived });
                    setEditing(null);
                  }}
                >
                  {item.archived ? t("company.restore") : t("company.archive")}
                </Button>
              </div>
            </div>
            {editing === item.id && (
              <div className="mt-2 grid gap-3 pb-3 sm:grid-cols-2">
                <TextField
                  id={`${prefix}-name`}
                  label={t("company.categoryName")}
                  maxLength={120}
                  required
                  value={item.name}
                  onChange={(event) => update(item.id, { name: event.currentTarget.value })}
                />
                <div className="grid gap-1.5">
                  <label htmlFor={`${prefix}-group`} className="text-body font-medium">
                    {t("company.reportingGroup")}
                  </label>
                  <NativeSelect
                    id={`${prefix}-group`}
                    value={item.group}
                    onChange={(event) => update(item.id, { group: event.currentTarget.value })}
                  >
                    {Object.entries(categoryGroups).map(([key, label]) => (
                      <option key={key} value={key}>
                        {label}
                      </option>
                    ))}
                  </NativeSelect>
                </div>
                <div className="sm:col-span-2">
                  <TextField
                    id={`${prefix}-description`}
                    label={t("company.descriptionOptional")}
                    maxLength={1000}
                    value={item.description}
                    onChange={(event) =>
                      update(item.id, { description: event.currentTarget.value })
                    }
                  />
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}
