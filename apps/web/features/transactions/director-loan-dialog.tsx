"use client";

import { t } from "@/i18n";
import { rich } from "@/i18n/rich";

import { deserializeMoney } from "@ambial/core/money";
import { useId, useState, useTransition } from "react";
import { recordDirectorLoanAction } from "@/app/app/companies/[companyId]/transactions/actions";
import { MoneyAmount } from "@/components/money/money-amount";
import { Button, Dialog, Feedback, SummaryList } from "@/components/ui";
import { formatDate } from "@/lib/format";
import type { ImportedStatementRow } from "@/lib/statement-import";

export function DirectorLoanDialog({
  companyId,
  companyName,
  row,
  onClose,
  onRecorded,
  onStale,
}: {
  companyId: string;
  companyName: string;
  row: ImportedStatementRow;
  onClose: () => void;
  onRecorded: () => void;
  onStale: () => void;
}) {
  const id = useId();
  const [confirmed, setConfirmed] = useState(false);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);

  function record() {
    if (!confirmed || pending || stale) return;
    setError("");
    startTransition(async () => {
      try {
        const result = await recordDirectorLoanAction(companyId, {
          transactionId: row.id,
          evidenceHash: row.evidenceHash,
        });
        if ("error" in result) {
          setError(result.error);
          setStale(Boolean(result.stale));
          if (result.stale) setConfirmed(false);
        } else onRecorded();
      } catch {
        setError(t("transactions.loanConfirmationUncertain"));
      }
    });
  }

  return (
    <Dialog
      eyebrow={companyName}
      title={t("transactions.recordLoanTitle", { companyName })}
      onClose={() => !pending && onClose()}
    >
      <div className="grid gap-5 p-6">
        <p>
          {rich("transactions.recordLoanEffect", {
            amount: <MoneyAmount value={deserializeMoney(row.amount)} />,
            companyName,
          })}
        </p>
        <SummaryList
          items={[
            { label: t("transactions.company"), value: companyName },
            { label: t("transactions.payment"), value: row.description },
            { label: t("transactions.date"), value: formatDate(row.completedDate) },
            {
              label: t("transactions.amount"),
              value: <MoneyAmount value={deserializeMoney(row.amount)} />,
            },
          ]}
        />
        <label htmlFor={id} className="flex items-start gap-2 text-body">
          <input
            id={id}
            type="checkbox"
            checked={confirmed}
            disabled={pending || stale}
            onChange={(event) => setConfirmed(event.currentTarget.checked)}
            className="mt-1 accent-foreground"
          />
          {t("transactions.recordLoanConsent", { companyName })}
        </label>
        {error && (
          <Feedback tone="danger" title={t("transactions.loanNotConfirmed")}>
            <p>{error}</p>
          </Feedback>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button onClick={onClose} disabled={pending}>
            {t("transactions.keepReviewing")}
          </Button>
          {stale ? (
            <Button variant="primary" onClick={onStale}>
              {t("transactions.reloadTransaction")}
            </Button>
          ) : (
            <Button variant="primary" loading={pending} disabled={!confirmed} onClick={record}>
              {t("transactions.confirmLoan")}
            </Button>
          )}
        </div>
      </div>
    </Dialog>
  );
}
