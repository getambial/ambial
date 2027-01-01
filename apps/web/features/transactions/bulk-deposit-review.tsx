"use client";

import { addMoney, type Currency, deserializeMoney, type Money } from "@ambial/core/money";
import { useRouter } from "next/navigation";
import { useId, useState } from "react";
import { recordDirectorLoansAction } from "@/app/app/companies/[companyId]/transactions/actions";
import { MoneyAmount } from "@/components/money/money-amount";
import { Button, DetailPanel, Dialog, Feedback, NativeSelect, SummaryList } from "@/components/ui";
import { useCompany, useShell } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import { isActionAllowed } from "@/lib/company-capabilities";
import { formatDate } from "@/lib/format";
import { defaultCounterpartyForActor, eligibleDirectorLoanParties } from "@/lib/parties";
import { isDateLocked } from "@/lib/period-locks";
import type { ImportedStatementRow } from "@/lib/statement-import";

type Review = {
  rows: ImportedStatementRow[];
  totals: Money[];
  approvalId: string;
  partyId: string | null;
  partyName: string | null;
};

export function BulkDepositReview({
  rows,
  onRecorded,
  onClose,
  onBack,
}: {
  rows: ImportedStatementRow[];
  onRecorded: (count: number) => void;
  onClose: () => void;
  onBack: () => void;
}) {
  const { companyId, companyName } = useCompany();
  const { company, capabilities, parties, partiesLoaded, currentUserId } = useShell();
  const lockDate = company.lockDate ?? null;
  const router = useRouter();
  const id = useId();
  const directorParties = eligibleDirectorLoanParties(parties);
  const defaultParty = defaultCounterpartyForActor(parties, currentUserId);
  const [partyId, setPartyId] = useState(defaultParty?.id ?? "");
  const selectedParty = directorParties.find((party) => party.id === partyId) ?? null;
  const selectedPartyInvalid = Boolean(partyId) && !selectedParty;
  const showPartyPicker =
    directorParties.length > 1 || (directorParties.length > 0 && !selectedParty);
  const noEligibleParties = partiesLoaded && directorParties.length === 0;
  const missingParty = (partiesLoaded || directorParties.length > 0) && !selectedParty;
  const actorIsSelectedParty = Boolean(
    selectedParty && currentUserId && selectedParty.linkedUserId === currentUserId,
  );
  const [source, setSource] = useState("");
  const [review, setReview] = useState<Review | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const totals = depositTotals(rows);
  const eligible = isActionAllowed(capabilities.directorLoans.create) && totals && rows.length > 0;

  const reviewParty = review?.partyId
    ? (directorParties.find((party) => party.id === review.partyId) ?? null)
    : selectedParty;
  const reviewPartyInvalid = Boolean(review?.partyId) && !reviewParty;
  const reviewPartyName = reviewParty?.displayName ?? review?.partyName ?? null;
  const liveRowIds = new Set(rows.map((row) => row.id));
  const reviewRowsLocked = Boolean(
    review?.rows.some((row) => isDateLocked(row.completedDate, lockDate)),
  );
  const reviewSelectionChanged = Boolean(
    review &&
      (review.rows.length !== rows.length || review.rows.some((row) => !liveRowIds.has(row.id))),
  );
  const reviewInvalidated = reviewRowsLocked || reviewSelectionChanged;
  const reviewBlocked = stale || !eligible || reviewPartyInvalid || reviewInvalidated;

  function openReview() {
    if (!eligible || !totals || source !== "personal" || missingParty) return;
    setConfirmed(false);
    setError("");
    setStale(false);
    setReview({
      rows: [...rows],
      totals,
      approvalId: crypto.randomUUID(),
      partyId: selectedParty?.id ?? null,
      partyName: selectedParty?.displayName ?? null,
    });
  }
  async function record() {
    if (!review || !confirmed || pending || reviewBlocked) return;
    setPending(true);
    setError("");
    try {
      const result = await recordDirectorLoansAction(
        companyId,
        review.rows.map((row) => ({
          transactionId: row.id,
          evidenceHash: row.evidenceHash,
          approvalId: review.approvalId,
          ...(review.partyId ? { partyId: review.partyId } : {}),
        })),
      );
      if ("error" in result) {
        setError(result.error);
        setStale(Boolean(result.stale));
        if (result.stale) setConfirmed(false);
      } else {
        setReview(null);
        onRecorded(review.rows.length);
        router.refresh();
      }
    } catch {
      setError(t("transactions.loanConfirmationUncertain"));
    } finally {
      setPending(false);
    }
  }
  function paymentList(items: ImportedStatementRow[]) {
    return (
      <ul className="max-h-48 divide-y divide-border overflow-auto">
        {items.map((row) => (
          <li key={row.id} className="flex justify-between gap-3 py-2 text-caption">
            <span>
              {formatDate(row.completedDate)} · {row.description}
            </span>
            <MoneyAmount value={deserializeMoney(row.amount)} />
          </li>
        ))}
      </ul>
    );
  }
  return (
    <>
      <DetailPanel
        title={t("bulkDeposits.selected", { count: rows.length })}
        eyebrow={companyName}
        onClose={onClose}
        closeLabel={t("bulkDeposits.clear")}
        className="lg:max-h-[calc(100dvh-32px)]"
        footer={
          <>
            <Button
              variant="primary"
              disabled={!eligible || source !== "personal" || missingParty}
              onClick={openReview}
            >
              {t("bulkDeposits.review", { count: rows.length })}
            </Button>
            <Button className="lg:hidden" onClick={onBack}>
              {t("transactions.backToPayments")}
            </Button>
          </>
        }
      >
        <div className="grid gap-5">
          <div className="grid gap-2">
            <label htmlFor={id} className="text-body">
              {t("bulkDeposits.source")}
            </label>
            <NativeSelect
              id={id}
              value={source}
              onChange={(event) => setSource(event.currentTarget.value)}
            >
              <option value="">{t("bulkDeposits.chooseSource")}</option>
              <option value="personal">
                {actorIsSelectedParty || directorParties.length === 0
                  ? t("transactions.myPersonalFunds")
                  : t("transactions.directorPersonalFunds")}
              </option>
            </NativeSelect>
          </div>
          {source === "personal" && noEligibleParties && (
            <Feedback tone="warning" title={t("transactions.noEligibleDirectorsTitle")}>
              <p>{t("transactions.noEligibleDirectorsHelp")}</p>
            </Feedback>
          )}
          {source === "personal" && selectedPartyInvalid && directorParties.length > 0 && (
            <Feedback tone="warning" title={t("company.selectedDirectorNoLongerActive")} />
          )}
          {source === "personal" && showPartyPicker && (
            <div className="grid gap-2">
              <label htmlFor={`${id}-party`} className="text-body">
                {t("bulkDeposits.director")}
              </label>
              <NativeSelect
                id={`${id}-party`}
                value={partyId}
                onChange={(event) => setPartyId(event.currentTarget.value)}
              >
                <option value="">{t("bulkDeposits.chooseDirector")}</option>
                {directorParties.map((party) => (
                  <option key={party.id} value={party.id}>
                    {party.displayName}
                  </option>
                ))}
              </NativeSelect>
            </div>
          )}
          {!eligible && <Feedback tone="danger" title={t("transactions.selectionStale")} />}
          <SummaryList
            items={(totals ?? []).map((total) => ({
              label: t("transactions.currencyTotal", { currency: total.currency }),
              value: <MoneyAmount value={total} />,
            }))}
          />
          <section aria-label={t("bulkDeposits.payments", { count: rows.length })}>
            {paymentList(rows)}
          </section>
        </div>
      </DetailPanel>
      {review && (
        <Dialog
          title={t("bulkDeposits.title", { count: review.rows.length, companyName })}
          onClose={() => {
            if (!pending) setReview(null);
          }}
        >
          <div className="grid gap-4 p-6">
            {reviewPartyInvalid && (
              <Feedback tone="warning" title={t("company.selectedDirectorNoLongerActive")} />
            )}
            {reviewInvalidated && (
              <Feedback tone="warning" title={t("transactions.selectionStale")} />
            )}
            <p>
              {reviewPartyName
                ? t("bulkDeposits.effectForParty", {
                    companyName,
                    partyName: reviewPartyName,
                  })
                : t("bulkDeposits.effect", { companyName })}
            </p>
            <SummaryList
              items={[
                ...(reviewPartyName
                  ? [{ label: t("bulkDeposits.director"), value: reviewPartyName }]
                  : []),
                ...review.totals.map((total) => ({
                  label: t("transactions.currencyTotal", { currency: total.currency }),
                  value: <MoneyAmount value={total} />,
                })),
              ]}
            />
            <details>
              <summary className="cursor-pointer text-body">
                {t("bulkDeposits.payments", { count: review.rows.length })}
              </summary>
              {paymentList(review.rows)}
            </details>
            <label className="flex items-start gap-2 text-body">
              <input
                type="checkbox"
                checked={confirmed}
                disabled={pending || reviewBlocked}
                className="mt-1 accent-foreground"
                onChange={(event) => setConfirmed(event.currentTarget.checked)}
              />
              {reviewPartyName
                ? t("bulkDeposits.consentForParty", {
                    companyName,
                    partyName: reviewPartyName,
                  })
                : t("bulkDeposits.consent", { companyName })}
            </label>
            {error && (
              <Feedback tone="danger" title={t("transactions.loanNotConfirmed")}>
                <p>{error}</p>
              </Feedback>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button disabled={pending} onClick={() => setReview(null)}>
                {t("transactions.keepReviewing")}
              </Button>
              {stale ? (
                <Button
                  variant="primary"
                  onClick={() => {
                    setReview(null);
                    onClose();
                    router.refresh();
                  }}
                >
                  {t("transactions.reloadTransactions")}
                </Button>
              ) : (
                <Button
                  variant="primary"
                  loading={pending}
                  disabled={!confirmed || pending || reviewBlocked}
                  onClick={record}
                >
                  {t("bulkDeposits.record", { count: review.rows.length })}
                </Button>
              )}
            </div>
          </div>
        </Dialog>
      )}
    </>
  );
}

function depositTotals(rows: ImportedStatementRow[]): Money[] | null {
  const sums = new Map<Currency, Money>();
  for (const row of rows) {
    const amount = deserializeMoney(row.amount);
    if (!row.paymentEligible || row.directorLoan || row.matchedInvoice || amount.minorUnits <= 0n)
      return null;
    const previous = sums.get(amount.currency);
    sums.set(amount.currency, previous ? addMoney(previous, amount) : amount);
  }
  return [...sums.values()];
}
