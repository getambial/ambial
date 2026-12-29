"use client";

import { createMoney, deserializeMoney } from "@ambial/core/money";
import { Check } from "lucide-react";
import { useId, useState } from "react";
import { matchStripePayoutAction } from "@/app/app/companies/[companyId]/transactions/actions";
import { MoneyAmount } from "@/components/money/money-amount";
import { Button, Dialog, Feedback, SummaryList } from "@/components/ui";
import { t } from "@/i18n";
import { rich } from "@/i18n/rich";
import { formatDate } from "@/lib/format";
import type { ImportedStatementRow } from "@/lib/statement-import";
import type { StripePayoutCandidate } from "@/lib/stripe-payouts";

export function StripePayoutMatchDialog({
  companyId,
  companyName,
  row,
  candidate,
  onClose,
  onMatched,
  onStale,
}: {
  companyId: string;
  companyName: string;
  row: ImportedStatementRow;
  candidate: StripePayoutCandidate;
  onClose: () => void;
  onMatched: () => void;
  onStale: () => void;
}) {
  const id = useId();
  const [approvalId] = useState(() => crypto.randomUUID());
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);

  const gross = deserializeMoney(candidate.grossSales);
  const refunds = deserializeMoney(candidate.refunds);
  const fees = deserializeMoney(candidate.fees);
  const net = deserializeMoney(candidate.net);
  const netSales = createMoney(gross.minorUnits - refunds.minorUnits, gross.currency);

  async function confirm() {
    if (pending || !confirmed || stale) return;
    setPending(true);
    setError(null);
    try {
      const result = await matchStripePayoutAction(companyId, {
        approvalId,
        transactionId: row.id,
        evidenceHash: row.evidenceHash,
        batchId: candidate.batchId,
      });
      if ("error" in result) {
        setError(result.error);
        if (result.stale) {
          setStale(true);
          setConfirmed(false);
        }
      } else {
        onMatched();
      }
    } catch {
      setError(t("transactions.stripePayoutMatchUncertain"));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog
      eyebrow={companyName}
      title={t("transactions.stripePayoutMatchTitle", { companyName })}
      onClose={() => {
        if (!pending) onClose();
      }}
    >
      <div className="grid gap-5 p-6">
        <p>
          {rich("transactions.stripePayoutMatchEffect", {
            net: <MoneyAmount value={net} />,
            payoutId: candidate.payoutId,
            companyName,
            netSales: <MoneyAmount value={netSales} />,
            fees: <MoneyAmount value={fees} />,
          })}
        </p>
        <SummaryList
          items={[
            { label: t("transactions.date"), value: formatDate(candidate.payoutDate) },
            { label: t("banking.stripePayoutId"), value: candidate.payoutId },
            { label: t("transactions.stripePayoutGross"), value: <MoneyAmount value={gross} /> },
            {
              label: t("transactions.stripePayoutRefunds"),
              value: <MoneyAmount value={refunds} />,
            },
            { label: t("transactions.stripePayoutFees"), value: <MoneyAmount value={fees} /> },
            {
              label: t("transactions.stripePayoutNet"),
              value: <MoneyAmount value={net} />,
              emphasis: true,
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
          {t("transactions.stripePayoutMatchConsent", { companyName })}
        </label>
        {error ? (
          <Feedback tone="danger" title={t("transactions.stripePayoutMatchNotConfirmed")}>
            <p>{error}</p>
          </Feedback>
        ) : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button onClick={onClose} disabled={pending}>
            {t("transactions.keepReviewing")}
          </Button>
          {stale ? (
            <Button variant="primary" onClick={onStale}>
              {t("transactions.reloadTransaction")}
            </Button>
          ) : (
            <Button
              variant="primary"
              leadingIcon={<Check />}
              loading={pending}
              disabled={!confirmed}
              onClick={confirm}
            >
              {t("transactions.confirmStripeMatch")}
            </Button>
          )}
        </div>
      </div>
    </Dialog>
  );
}
