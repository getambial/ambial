"use client";

import { deserializeMoney } from "@ambial/core/money";
import { Check, RotateCcw } from "lucide-react";
import { useId, useState } from "react";
import {
  recordBankTreatmentAction,
  reverseBankExpenseAction,
  reverseBankTreatmentAction,
  reverseDirectorLoanAction,
  reverseDirectorLoanRepaymentAction,
  reversePaymentMatchAction,
  reverseStripePayoutMatchAction,
} from "@/app/app/companies/[companyId]/transactions/actions";
import { MoneyAmount } from "@/components/money/money-amount";
import { Button, Dialog, Feedback, SummaryList, Textarea } from "@/components/ui";
import { t } from "@/i18n";
import { rich } from "@/i18n/rich";
import type { ExpenseCategoryChoice } from "@/lib/expenses";
import { formatDate } from "@/lib/format";
import type { ImportedStatementRow } from "@/lib/statement-import";
import {
  type BankReversalEntry,
  type BankTreatmentKind,
  MAX_REVERSAL_REASON_LENGTH,
} from "@/lib/treatments";

const treatmentKindLabels: Record<BankTreatmentKind, Parameters<typeof t>[0]> = {
  "other-income": "transactions.otherIncome",
  "expense-refund": "transactions.expenseRefund",
  dividend: "transactions.dividend",
  "owner-drawings": "transactions.ownerDrawings",
  "owner-capital": "transactions.ownerCapital",
  "tax-payment": "transactions.taxPayment",
};

export function treatmentLabel(kind: BankTreatmentKind): string {
  return t(treatmentKindLabels[kind]);
}

function magnitude(row: ImportedStatementRow) {
  const money = deserializeMoney(row.amount);
  return {
    currency: money.currency,
    minorUnits: money.minorUnits < 0n ? -money.minorUnits : money.minorUnits,
  };
}

export function BankTreatmentDialog({
  companyId,
  companyName,
  row,
  kind,
  category,
  note,
  onClose,
  onRecorded,
  onStale,
}: {
  companyId: string;
  companyName: string;
  row: ImportedStatementRow;
  kind: BankTreatmentKind;
  category?: ExpenseCategoryChoice;
  note: string;
  onClose: () => void;
  onRecorded: () => void;
  onStale: () => void;
}) {
  const id = useId();
  const [approvalId] = useState(() => crypto.randomUUID());
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const amount = magnitude(row);
  const trimmedNote = note.trim();

  const title =
    kind === "dividend"
      ? t("transactions.recordDividendTitle", { companyName })
      : kind === "owner-drawings"
        ? t("transactions.recordOwnerDrawingsTitle", { companyName })
        : kind === "owner-capital"
          ? t("transactions.recordOwnerCapitalTitle", { companyName })
          : kind === "tax-payment"
            ? t("transactions.recordTaxPaymentTitle", { companyName })
            : kind === "expense-refund"
              ? t("transactions.recordExpenseRefundTitle", { companyName })
              : t("transactions.recordOtherIncomeTitle", { companyName });

  const effect =
    kind === "dividend"
      ? rich("transactions.recordDividendEffect", {
          amount: <MoneyAmount value={amount} />,
          companyName,
        })
      : kind === "owner-drawings"
        ? rich("transactions.recordOwnerDrawingsEffect", {
            amount: <MoneyAmount value={amount} />,
            companyName,
          })
        : kind === "owner-capital"
          ? rich("transactions.recordOwnerCapitalEffect", {
              amount: <MoneyAmount value={amount} />,
              companyName,
            })
          : kind === "tax-payment"
            ? rich("transactions.recordTaxPaymentEffect", {
                amount: <MoneyAmount value={amount} />,
                companyName,
              })
            : kind === "expense-refund"
              ? rich("transactions.recordExpenseRefundEffect", {
                  amount: <MoneyAmount value={amount} />,
                  category: category?.name ?? "",
                  companyName,
                })
              : rich("transactions.recordOtherIncomeEffect", {
                  amount: <MoneyAmount value={amount} />,
                  companyName,
                });

  async function confirm() {
    if (pending || !confirmed || stale) return;
    setPending(true);
    setError(null);
    try {
      const result = await recordBankTreatmentAction(companyId, {
        approvalId,
        transactionId: row.id,
        evidenceHash: row.evidenceHash,
        kind,
        ...(kind === "expense-refund" && category
          ? { category: category.id, categoryName: category.name }
          : {}),
        ...(trimmedNote ? { note: trimmedNote } : {}),
      });
      if ("error" in result) {
        setError(result.error);
        if (result.stale) {
          setStale(true);
          setConfirmed(false);
        }
      } else {
        onRecorded();
      }
    } catch {
      setError(t("transactions.treatmentConfirmationUncertain"));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog
      eyebrow={companyName}
      title={title}
      onClose={() => {
        if (!pending) onClose();
      }}
    >
      <div className="grid gap-5 p-6">
        <p>{effect}</p>
        <SummaryList
          items={[
            { label: t("transactions.company"), value: companyName },
            { label: t("transactions.date"), value: formatDate(row.completedDate) },
            { label: t("transactions.bankDescription"), value: row.description },
            { label: t("transactions.wallet"), value: `${row.account} · ${row.amount.currency}` },
            { label: t("transactions.amount"), value: <MoneyAmount value={amount} /> },
            { label: t("transactions.status"), value: treatmentLabel(kind) },
            ...(kind === "expense-refund" && category
              ? [{ label: t("transactions.category"), value: category.name }]
              : []),
            ...(trimmedNote ? [{ label: t("transactions.noteOptional"), value: trimmedNote }] : []),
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
          {t("transactions.treatmentConsent", { companyName })}
        </label>
        {error ? (
          <Feedback tone="danger" title={t("transactions.treatmentNotConfirmed")}>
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
              {t("transactions.confirmClassification")}
            </Button>
          )}
        </div>
      </div>
    </Dialog>
  );
}

export type ReverseClassificationMode =
  | { kind: "expense"; approvalGeneration: number }
  | { kind: "treatment"; treatmentId: string }
  | { kind: "stripe-payout"; matchId: string }
  | { kind: "invoice-payment"; matchId: string }
  | { kind: "director-loan"; recordId: string }
  | { kind: "loan-repayment"; recordId: string };

export type ReverseClassificationTarget = {
  transactionId: string;
  evidenceHash: string;
  completedDate: string;
  description: string;
  row: ImportedStatementRow;
  mode: ReverseClassificationMode;
};

export function sameReverseTarget(
  a: ReverseClassificationTarget | null,
  b: ReverseClassificationTarget | null,
): boolean {
  if (!a || !b) return false;
  if (a.transactionId !== b.transactionId || a.evidenceHash !== b.evidenceHash) return false;
  if (a.mode.kind !== b.mode.kind) return false;
  switch (a.mode.kind) {
    case "expense":
      return b.mode.kind === "expense" && a.mode.approvalGeneration === b.mode.approvalGeneration;
    case "treatment":
      return b.mode.kind === "treatment" && a.mode.treatmentId === b.mode.treatmentId;
    case "stripe-payout":
      return b.mode.kind === "stripe-payout" && a.mode.matchId === b.mode.matchId;
    case "invoice-payment":
      return b.mode.kind === "invoice-payment" && a.mode.matchId === b.mode.matchId;
    case "director-loan":
      return b.mode.kind === "director-loan" && a.mode.recordId === b.mode.recordId;
    case "loan-repayment":
      return b.mode.kind === "loan-repayment" && a.mode.recordId === b.mode.recordId;
  }
}

export function ReverseClassificationDialog({
  companyId,
  companyName,
  target,
  stale = false,
  onClose,
  onReversed,
}: {
  companyId: string;
  companyName: string;
  target: ReverseClassificationTarget;
  stale?: boolean;
  onClose: () => void;
  onReversed: () => void;
}) {
  const id = useId();
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmed = reason.trim();

  async function submit() {
    if (pending || stale || !trimmed) return;
    setPending(true);
    setError(null);
    try {
      const base = {
        transactionId: target.transactionId,
        evidenceHash: target.evidenceHash,
        reason: trimmed,
      };
      const { mode } = target;
      const result =
        mode.kind === "expense"
          ? await reverseBankExpenseAction(companyId, {
              ...base,
              approvalGeneration: mode.approvalGeneration,
            })
          : mode.kind === "stripe-payout"
            ? await reverseStripePayoutMatchAction(companyId, { ...base, matchId: mode.matchId })
            : mode.kind === "invoice-payment"
              ? await reversePaymentMatchAction(companyId, { ...base, matchId: mode.matchId })
              : mode.kind === "director-loan"
                ? await reverseDirectorLoanAction(companyId, {
                    ...base,
                    recordId: mode.recordId,
                  })
                : mode.kind === "loan-repayment"
                  ? await reverseDirectorLoanRepaymentAction(companyId, {
                      ...base,
                      recordId: mode.recordId,
                    })
                  : await reverseBankTreatmentAction(companyId, {
                      ...base,
                      treatmentId: mode.treatmentId,
                    });
      if ("error" in result) setError(result.error);
      else onReversed();
    } catch {
      setError(t("transactions.reversalUncertain"));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog
      eyebrow={companyName}
      title={t("transactions.reverseClassificationTitle", { companyName })}
      onClose={() => {
        if (!pending) onClose();
      }}
    >
      <div className="grid gap-5 p-6">
        <p className="text-body text-muted-foreground">
          {t("transactions.reverseClassificationHelp")}
        </p>
        <SummaryList
          items={[
            { label: t("transactions.date"), value: formatDate(target.completedDate) },
            { label: t("transactions.bankDescription"), value: target.description },
            {
              label: t("transactions.amount"),
              value: <MoneyAmount value={magnitude(target.row)} />,
            },
          ]}
        />
        {stale ? <Feedback tone="warning" title={t("transactions.reversalTargetChanged")} /> : null}
        <div className="grid gap-1.5">
          <label htmlFor={id} className="text-body font-medium">
            {t("transactions.reversalReason")}
          </label>
          <Textarea
            id={id}
            required
            maxLength={MAX_REVERSAL_REASON_LENGTH}
            placeholder={t("transactions.reversalReasonPlaceholder")}
            value={reason}
            disabled={pending || stale}
            onChange={(event) => setReason(event.currentTarget.value)}
          />
        </div>
        {error ? (
          <Feedback tone="danger" title={t("transactions.reversalNotConfirmed")}>
            <p>{error}</p>
          </Feedback>
        ) : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button onClick={onClose} disabled={pending}>
            {t("transactions.keepReviewing")}
          </Button>
          {!stale ? (
            <Button
              variant="danger"
              leadingIcon={<RotateCcw />}
              loading={pending}
              disabled={!trimmed}
              onClick={submit}
            >
              {t("transactions.confirmReversal")}
            </Button>
          ) : null}
        </div>
      </div>
    </Dialog>
  );
}

export function ReversalHistorySection({ history }: { history?: BankReversalEntry[] }) {
  if (!history?.length) return null;
  return (
    <section className="grid gap-2">
      <h3 className="text-body font-medium">{t("transactions.reversalHistory")}</h3>
      <ul className="divide-y divide-border">
        {history.map((entry) => (
          <li key={entry.id} className="grid gap-1 py-2 text-caption">
            <span>{entry.reason}</span>
            <span className="text-muted-foreground">
              {t("transactions.reversedBy", {
                kind:
                  entry.kind === "expense"
                    ? t("transactions.expenseLabel")
                    : entry.kind === "stripe-payout"
                      ? t("transactions.stripePayoutLabel")
                      : entry.kind === "invoice-payment"
                        ? t("transactions.invoicePaymentLabel")
                        : entry.kind === "director-loan"
                          ? t("transactions.directorLoanLabel")
                          : entry.kind === "loan-repayment"
                            ? t("transactions.loanRepaymentLabel")
                            : treatmentLabel(entry.kind).toLocaleLowerCase(),
                date: formatDate(entry.reversedAt.slice(0, 10)),
                name: entry.reversedByName,
              })}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
