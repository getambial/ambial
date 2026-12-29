"use client";

import { t } from "@/i18n";
import { rich } from "@/i18n/rich";

import type { Money } from "@ambial/core/money";
import type { TaxRate } from "@ambial/core/tax";
import { Check } from "lucide-react";
import { useId, useState } from "react";

import { approveExpenseAction } from "@/app/app/companies/[companyId]/transactions/actions";
import { MoneyAmount } from "@/components/money/money-amount";
import { Button, Dialog, Feedback, SummaryList } from "@/components/ui";
import { formatDate } from "@/lib/format";
import type { ExpenseCategoryChoice } from "@/lib/expenses";
import type { ImportedStatementRow } from "@/lib/statement-import";
import { computeExpenseVat } from "@/lib/vat";

export function ImportedExpenseDialog({
  companyId,
  companyName,
  row,
  amount,
  expenseDescription,
  category,
  vatRate,
  onClose,
  onApproved,
}: {
  companyId: string;
  companyName: string;
  row: ImportedStatementRow;
  amount: Money;
  expenseDescription: string;
  category: ExpenseCategoryChoice;
  vatRate?: TaxRate;
  onClose: () => void;
  onApproved: () => void;
}) {
  const id = useId();
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const vatBreakdown = vatRate ? computeExpenseVat(amount, vatRate) : null;

  async function approve() {
    if (pending || !confirmed) return;
    setPending(true);
    setError(null);
    try {
      const result = await approveExpenseAction(companyId, {
        transactionId: row.id,
        evidenceHash: row.evidenceHash,
        category: category.id,
        categoryName: category.name,
        expenseDescription,
        ...(vatRate ? { vatRateId: vatRate.id } : {}),
      });
      if ("error" in result) setError(result.error);
      else onApproved();
    } catch {
      setError(t("transactions.expenseApprovalUncertain"));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog
      eyebrow={companyName}
      title={t("transactions.approveExpenseTitle", { companyName })}
      onClose={() => {
        if (!pending) onClose();
      }}
    >
      <div className="grid gap-5 p-6">
        <p>
          {vatRate
            ? rich("transactions.approveExpenseVatEffect", {
                amount: <MoneyAmount value={amount} />,
                category: category.name,
                companyName,
                vatRate: vatRate.name,
              })
            : rich("transactions.approveExpenseEffect", {
                amount: <MoneyAmount value={amount} />,
                category: category.name,
                companyName,
              })}
        </p>
        <SummaryList
          items={[
            { label: t("transactions.company"), value: companyName },
            { label: t("transactions.date"), value: formatDate(row.completedDate) },
            { label: t("transactions.bankDescription"), value: row.description },
            ...(expenseDescription
              ? [{ label: t("transactions.expenseDescription"), value: expenseDescription }]
              : []),
            { label: t("transactions.wallet"), value: `${row.account} · ${row.amount.currency}` },
            { label: t("transactions.expenseAmount"), value: <MoneyAmount value={amount} /> },
            { label: t("transactions.category"), value: category.name },
            ...(vatRate && vatBreakdown
              ? [
                  { label: t("transactions.vatRate"), value: vatRate.name },
                  {
                    label: t("transactions.vatNetAmount"),
                    value: (
                      <MoneyAmount
                        value={{
                          currency: amount.currency,
                          minorUnits: BigInt(vatBreakdown.netMinorUnits),
                        }}
                      />
                    ),
                  },
                  {
                    label:
                      vatRate.treatment === "reverse-charge"
                        ? t("transactions.vatReverseCharge")
                        : t("transactions.vatAmount"),
                    value: (
                      <MoneyAmount
                        value={{
                          currency: amount.currency,
                          minorUnits: BigInt(
                            vatRate.treatment === "reverse-charge"
                              ? vatBreakdown.reverseChargeVatMinorUnits
                              : vatBreakdown.vatMinorUnits,
                          ),
                        }}
                      />
                    ),
                  },
                ]
              : []),
          ]}
        />
        <label htmlFor={id} className="flex items-start gap-2 text-body">
          <input
            id={id}
            type="checkbox"
            checked={confirmed}
            disabled={pending}
            onChange={(event) => setConfirmed(event.currentTarget.checked)}
            className="mt-1 accent-foreground"
          />
          {t("transactions.approveExpenseConsent", { companyName })}
        </label>
        {error ? (
          <Feedback tone="danger" title={t("transactions.expenseNotConfirmed")}>
            <p>{error}</p>
          </Feedback>
        ) : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button onClick={onClose} disabled={pending}>
            {t("transactions.keepReviewing")}
          </Button>
          <Button
            variant="primary"
            leadingIcon={<Check />}
            loading={pending}
            disabled={!confirmed}
            onClick={approve}
          >
            {t("transactions.approveExpense")}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
