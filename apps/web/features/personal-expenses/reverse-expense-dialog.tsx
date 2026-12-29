"use client";

import { deserializeMoney } from "@ambial/core/money";
import { useId, useState } from "react";
import { reversePersonalExpenseAction } from "@/app/app/companies/[companyId]/transactions/personal-expense-actions";
import { formatMoney } from "@/components/money/format-money";
import { Button, Dialog, Feedback, SummaryList, TextField } from "@/components/ui";
import { useCompany } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import { formatDate } from "@/lib/format";
import type { PersonalExpense } from "@/lib/personal-expenses";

export function ReverseExpenseDialog({
  expense,
  onClose,
  onReversed,
}: {
  expense: PersonalExpense;
  onClose: () => void;
  onReversed: () => void;
}) {
  const { companyId, companyName } = useCompany();
  const id = useId();
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const amount = formatMoney(deserializeMoney(expense.amount));
  async function confirm() {
    if (pending || !reason.trim()) return;
    setPending(true);
    setError("");
    try {
      const response = await reversePersonalExpenseAction(companyId, {
        expenseId: expense.id,
        amount: expense.amount,
        reason: reason.trim(),
      });
      if ("error" in response) setError(response.error);
      else onReversed();
    } catch {
      setError(t("personal.reversalFailed"));
    } finally {
      setPending(false);
    }
  }
  return (
    <Dialog
      eyebrow={companyName}
      title={t("personal.reverseTitle")}
      onClose={() => {
        if (!pending) onClose();
      }}
    >
      <div className="grid gap-5 p-6">
        <SummaryList
          items={[
            { label: t("personal.supplier"), value: expense.supplier },
            { label: t("personal.amount"), value: amount },
            { label: t("personal.category"), value: expense.categoryName },
          ]}
        />
        <p>
          {t("personal.reversalEffect", {
            date: formatDate(expense.date),
            payer: expense.paidByName,
            amount,
          })}
        </p>
        <p className="text-caption text-muted-foreground">{t("personal.overpaymentEffect")}</p>
        <TextField
          id={id}
          label={t("personal.reversalReason")}
          value={reason}
          onChange={(event) => setReason(event.currentTarget.value)}
          maxLength={1000}
          required
          disabled={pending}
        />
        {error && <Feedback tone="danger" title={error} />}
        <div className="flex flex-wrap justify-end gap-2">
          <Button disabled={pending} onClick={onClose}>
            {t("personal.cancel")}
          </Button>
          <Button
            variant="danger"
            loading={pending}
            disabled={!reason.trim() || pending}
            onClick={confirm}
          >
            {t("personal.reverse")}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
