"use client";

import { t } from "@/i18n";
import { rich } from "@/i18n/rich";

import { deserializeMoney } from "@ambial/core/money";
import { useId, useState } from "react";
import { matchPaymentAction } from "@/app/app/companies/[companyId]/transactions/actions";
import { MoneyAmount } from "@/components/money/money-amount";
import { Button, Dialog, Feedback, SummaryList } from "@/components/ui";
import type { PaymentCandidate } from "@/lib/payments";
import type { ImportedStatementRow } from "@/lib/statement-import";

export function PaymentMatchDialog({
  companyId,
  companyName,
  row,
  invoice,
  onClose,
  onStale,
  onMatched,
}: {
  companyId: string;
  companyName: string;
  row: ImportedStatementRow;
  invoice: PaymentCandidate;
  onClose: () => void;
  onStale: () => void;
  onMatched: () => void;
}) {
  const id = useId();
  const [approvalId] = useState(() => crypto.randomUUID());
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);

  async function match() {
    if (!confirmed || pending || stale) return;
    setPending(true);
    setError("");
    try {
      const result = await matchPaymentAction(companyId, {
        approvalId,
        transactionId: row.id,
        evidenceHash: row.evidenceHash,
        invoiceId: invoice.invoiceId,
        invoiceVersion: invoice.version,
      });
      if ("error" in result) {
        setError(result.error);
        setStale(Boolean(result.stale));
        if (result.stale) setConfirmed(false);
      } else onMatched();
    } catch {
      setError(t("transactions.paymentMatchUncertain"));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog
      eyebrow={companyName}
      title={t("transactions.matchPaymentTitle", { companyName })}
      onClose={() => !pending && onClose()}
    >
      <div className="grid gap-5 p-6">
        <p>
          {rich("transactions.matchPaymentEffect", {
            amount: <MoneyAmount value={deserializeMoney(row.amount)} />,
            number: invoice.number,
            companyName,
          })}
        </p>
        <SummaryList
          items={[
            { label: t("transactions.company"), value: companyName },
            { label: t("transactions.payment"), value: row.description },
            {
              label: t("transactions.paymentAmount"),
              value: <MoneyAmount value={deserializeMoney(row.amount)} />,
            },
            { label: t("transactions.invoice"), value: invoice.number },
            { label: t("transactions.customer"), value: invoice.customer },
            {
              label: t("transactions.invoiceAmount"),
              value: <MoneyAmount value={deserializeMoney(invoice.amount)} />,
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
          {t("transactions.matchPaymentConsent", { companyName })}
        </label>
        {error && (
          <Feedback tone="danger" title={t("transactions.matchNotConfirmed")}>
            <p>{error}</p>
          </Feedback>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button onClick={onClose} disabled={pending}>
            {t("transactions.keepReviewing")}
          </Button>
          {stale ? (
            <Button variant="primary" onClick={onStale}>
              {t("transactions.reloadInvoices")}
            </Button>
          ) : (
            <Button variant="primary" loading={pending} disabled={!confirmed} onClick={match}>
              {t("transactions.matchPayment")}
            </Button>
          )}
        </div>
      </div>
    </Dialog>
  );
}
