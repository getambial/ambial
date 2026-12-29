"use client";
import { deserializeMoney } from "@ambial/core/money";
import { MoneyAmount } from "@/components/money/money-amount";
import {
  Badge,
  EmptyState,
  Table,
  TableHeader,
  TableHead,
  TableRow,
  TableBody,
  TableCell,
  TableRowLink,
  useDetailPanelReveal,
} from "@/components/ui";
import { PersonalExpenseDetail } from "@/features/personal-expenses/personal-expense-detail";
import { t } from "@/i18n";
import { formatDate } from "@/lib/format";
import type { PersonalExpense } from "@/lib/personal-expenses";
import type { Receipt } from "@/lib/receipts";
import { cn } from "@/lib/utils";

export function PersonalExpensesTable({
  companyId,
  expenses,
  receipts,
  selectedId,
  hrefFor,
  onClose,
}: {
  companyId: string;
  expenses: PersonalExpense[];
  receipts: Receipt[];
  selectedId: string | null;
  hrefFor: (id: string) => string;
  onClose: () => void;
}) {
  const selected = expenses.find((expense) => expense.id === selectedId);
  const { panelRef, rememberListPosition } = useDetailPanelReveal(selected?.id);
  if (!expenses.length)
    return (
      <EmptyState
        className="rounded-lg border border-border"
        title={t("transactions.noPersonalExpenses")}
        description={t("transactions.personalExpenseHint")}
      />
    );
  return (
    <div
      className={cn(
        "grid items-start gap-5",
        selected && "lg:grid-cols-[minmax(0,1fr)_minmax(360px,420px)]",
      )}
    >
      <div className={cn("min-w-0 rounded-lg border border-border", selected && "max-lg:hidden")}>
        <Table aria-label={t("transactions.personalExpenses")}>
          <TableHeader>
            <TableRow>
              <TableHead>{t("transactions.date")}</TableHead>
              <TableHead>{t("transactions.supplier")}</TableHead>
              <TableHead>{t("transactions.category")}</TableHead>
              <TableHead align="end">{t("transactions.amount")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {expenses.map((expense) => (
              <TableRow key={expense.id} interactive selected={selected?.id === expense.id}>
                <TableCell>{formatDate(expense.date)}</TableCell>
                <TableCell>
                  <TableRowLink
                    href={hrefFor(expense.id)}
                    scroll={false}
                    current={selected?.id === expense.id}
                    onClick={rememberListPosition}
                  >
                    {expense.supplier}
                  </TableRowLink>
                  {expense.reversal && <Badge className="ml-2">{t("personal.reversed")}</Badge>}
                </TableCell>
                <TableCell>{expense.categoryName}</TableCell>
                <TableCell align="end">
                  <MoneyAmount value={deserializeMoney(expense.amount)} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {selected && (
        <div ref={panelRef} className="min-w-0 lg:sticky lg:top-4">
          <PersonalExpenseDetail
            key={selected.id}
            companyId={companyId}
            expense={selected}
            receipts={receipts}
            onClose={onClose}
          />
        </div>
      )}
    </div>
  );
}
