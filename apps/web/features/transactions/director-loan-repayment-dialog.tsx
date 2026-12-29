"use client";

import { t } from "@/i18n";

import { deserializeMoney } from "@ambial/core/money";
import { useCallback, useEffect, useId, useState, useTransition } from "react";
import {
  previewDirectorLoanRepaymentAction,
  recordDirectorLoanRepaymentAction,
} from "@/app/app/companies/[companyId]/transactions/actions";
import { MoneyAmount } from "@/components/money/money-amount";
import { Button, Dialog, Feedback, SummaryList } from "@/components/ui";
import type { DirectorLoanRepaymentPreview } from "@/lib/loan-repayments";
import { formatDate } from "@/lib/format";
import type { ImportedStatementRow } from "@/lib/statement-import";

export function DirectorLoanRepaymentDialog({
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
  const [preview, setPreview] = useState<DirectorLoanRepaymentPreview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [loading, startLoading] = useTransition();
  const [pending, startRecording] = useTransition();
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const load = useCallback(() => {
    setError("");
    setPreview(null);
    setConfirmed(false);
    startLoading(async () => {
      try {
        const result = await previewDirectorLoanRepaymentAction(companyId, {
          transactionId: row.id,
          evidenceHash: row.evidenceHash,
        });
        if ("error" in result) {
          setError(result.error);
          setStale(Boolean(result.stale));
        } else setPreview(result.data);
      } catch {
        setError(t("transactions.repaymentLoadFailed"));
      }
    });
  }, [companyId, row.id, row.evidenceHash]);
  useEffect(() => load(), [load]);

  function record() {
    if (!confirmed || !preview?.eligible || pending || stale) return;
    setError("");
    startRecording(async () => {
      try {
        const result = await recordDirectorLoanRepaymentAction(companyId, {
          transactionId: row.id,
          evidenceHash: row.evidenceHash,
          expectedBefore: preview.before,
        });
        if ("error" in result) {
          setError(result.error);
          setStale(Boolean(result.stale));
          if (result.stale) setConfirmed(false);
        } else onRecorded();
      } catch {
        setError(t("transactions.repaymentConfirmationUncertain"));
      }
    });
  }

  return (
    <Dialog
      eyebrow={companyName}
      title={t("transactions.recordRepaymentTitle", { companyName })}
      onClose={() => !pending && onClose()}
    >
      <div className="grid gap-5 p-6">
        <p>{t("transactions.recordRepaymentEffect", { companyName })}</p>
        <SummaryList
          items={[
            { label: t("transactions.company"), value: companyName },
            { label: t("transactions.payment"), value: row.description },
            { label: t("transactions.date"), value: formatDate(row.completedDate) },
            ...(preview
              ? [
                  {
                    label: t("transactions.owedToYouBefore"),
                    value: <MoneyAmount value={deserializeMoney(preview.before)} />,
                  },
                  {
                    label: t("transactions.repayment"),
                    value: <MoneyAmount value={deserializeMoney(preview.repayment)} />,
                  },
                  {
                    label: t("transactions.owedToYouAfter"),
                    value: <MoneyAmount value={deserializeMoney(preview.after)} />,
                  },
                ]
              : []),
          ]}
        />
        {loading && <p role="status">{t("transactions.loadingRepaymentBalance")}</p>}
        {preview && !preview.eligible && (
          <Feedback tone="warning" title={t("transactions.repaymentCannotBeRecorded")}>
            {t("transactions.repaymentBalanceInsufficient")}
          </Feedback>
        )}
        {preview?.eligible && (
          <label htmlFor={id} className="flex items-start gap-2 text-body">
            <input
              id={id}
              type="checkbox"
              checked={confirmed}
              disabled={pending || stale}
              onChange={(event) => setConfirmed(event.currentTarget.checked)}
              className="mt-1 accent-foreground"
            />
            {t("transactions.recordRepaymentConsent", { companyName })}
          </label>
        )}
        {error && (
          <Feedback tone="danger" title={t("transactions.repaymentNotConfirmed")}>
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
          ) : !preview && !loading ? (
            <Button variant="primary" onClick={load}>
              {t("transactions.retryLoadingRepayment")}
            </Button>
          ) : preview?.eligible ? (
            <Button variant="primary" loading={pending} disabled={!confirmed} onClick={record}>
              {t("transactions.confirmRepayment")}
            </Button>
          ) : null}
        </div>
      </div>
    </Dialog>
  );
}
