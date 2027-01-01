"use client";

import { deserializeMoney } from "@ambial/core/money";
import { useState } from "react";
import {
  attachPersonalReceiptAction,
  unlinkPersonalReceiptAction,
} from "@/app/app/companies/[companyId]/transactions/personal-expense-actions";
import { MoneyAmount } from "@/components/money/money-amount";
import { Button, Dialog, Feedback, SummaryList } from "@/components/ui";
import { ReceiptPreview } from "@/features/documents/receipt-preview";
import { t } from "@/i18n";
import { formatDate } from "@/lib/format";
import type { PersonalExpense } from "@/lib/personal-expenses";
import type { Receipt } from "@/lib/receipts";

export function PersonalReceiptDialog({
  companyId,
  expense,
  receipt,
  onClose,
  mode,
  onSaved,
}: {
  companyId: string;
  expense: PersonalExpense;
  receipt: Receipt;
  onClose: () => void;
  mode: "link" | "unlink";
  onSaved: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function save() {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      const action = mode === "link" ? attachPersonalReceiptAction : unlinkPersonalReceiptAction;
      const result = await action(companyId, receipt.id, expense.id);
      if ("error" in result) setError(result.error);
      else onSaved();
    } catch {
      setError(t(mode === "link" ? "personal.linkFailed" : "personal.unlinkFailed"));
    } finally {
      setPending(false);
    }
  }
  return (
    <Dialog
      title={t(mode === "link" ? "personal.linkTitle" : "personal.unlinkTitle")}
      onClose={() => {
        if (!pending) onClose();
      }}
    >
      <div className="grid gap-5 p-6">
        <p className="break-words">{receipt.fileName}</p>
        <ReceiptPreview companyId={companyId} receipt={receipt} />
        <SummaryList
          items={[
            { label: t("personal.supplier"), value: expense.supplier },
            { label: t("personal.paidBy"), value: expense.paidByName },
            { label: t("personal.date"), value: formatDate(expense.date) },
            {
              label: t("personal.amount"),
              value: <MoneyAmount value={deserializeMoney(expense.amount)} />,
            },
          ]}
        />
        <p>
          {mode === "link"
            ? t("personal.linkEffect", { payer: expense.paidByName })
            : t("personal.unlinkEffect")}
        </p>
        {error && <Feedback tone="danger" title={error} />}
        <div className="flex flex-wrap justify-end gap-2">
          <Button disabled={pending} onClick={onClose}>
            {t("personal.cancel")}
          </Button>
          <Button variant="primary" loading={pending} onClick={save}>
            {t(mode === "link" ? "personal.link" : "documents.unlinkReceipt")}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
