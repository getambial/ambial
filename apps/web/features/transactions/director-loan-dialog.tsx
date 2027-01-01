"use client";

import { t } from "@/i18n";
import { rich } from "@/i18n/rich";

import { deserializeMoney } from "@ambial/core/money";
import { useId, useState, useTransition } from "react";
import { recordDirectorLoanAction } from "@/app/app/companies/[companyId]/transactions/actions";
import { MoneyAmount } from "@/components/money/money-amount";
import { Button, Dialog, Feedback, NativeSelect, SummaryList } from "@/components/ui";
import { useOptionalShell } from "@/features/shell/shell-context";
import { formatDate } from "@/lib/format";
import { defaultCounterpartyForActor, eligibleDirectorLoanParties } from "@/lib/parties";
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
  const shell = useOptionalShell();
  const directorParties = eligibleDirectorLoanParties(shell?.parties ?? []);
  const defaultParty = defaultCounterpartyForActor(shell?.parties ?? [], shell?.currentUserId);
  const [partyId, setPartyId] = useState(defaultParty?.id ?? "");
  const selectedParty = directorParties.find((party) => party.id === partyId) ?? null;
  const selectedPartyInvalid = Boolean(partyId) && !selectedParty;
  const partiesLoaded = Boolean(shell?.partiesLoaded);
  const noEligibleParties = partiesLoaded && directorParties.length === 0;
  const showPartyPicker =
    directorParties.length > 1 || (directorParties.length > 0 && !selectedParty);
  const missingParty = (partiesLoaded || directorParties.length > 0) && !selectedParty;
  const [approvalId] = useState(() => crypto.randomUUID());
  const [confirmed, setConfirmed] = useState(false);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);

  function record() {
    if (!confirmed || pending || stale || missingParty) return;
    setError("");
    startTransition(async () => {
      try {
        const result = await recordDirectorLoanAction(companyId, {
          transactionId: row.id,
          evidenceHash: row.evidenceHash,
          approvalId,
          ...(selectedParty ? { partyId: selectedParty.id } : {}),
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
          {selectedParty
            ? rich("transactions.recordLoanEffectForParty", {
                amount: <MoneyAmount value={deserializeMoney(row.amount)} />,
                companyName,
                partyName: selectedParty.displayName,
              })
            : rich("transactions.recordLoanEffect", {
                amount: <MoneyAmount value={deserializeMoney(row.amount)} />,
                companyName,
              })}
        </p>
        {noEligibleParties && (
          <Feedback tone="warning" title={t("transactions.noEligibleDirectorsTitle")}>
            <p>{t("transactions.noEligibleDirectorsHelp")}</p>
          </Feedback>
        )}
        {selectedPartyInvalid && directorParties.length > 0 && (
          <Feedback tone="warning" title={t("company.selectedDirectorNoLongerActive")} />
        )}
        {showPartyPicker && (
          <label htmlFor={`${id}-party`} className="grid gap-2 text-body font-medium">
            {t("transactions.director")}
            <NativeSelect
              id={`${id}-party`}
              value={partyId}
              disabled={pending || stale}
              onChange={(event) => {
                setPartyId(event.currentTarget.value);
                setConfirmed(false);
                setError("");
              }}
            >
              <option value="">{t("transactions.chooseDirector")}</option>
              {directorParties.map((party) => (
                <option key={party.id} value={party.id}>
                  {party.displayName}
                </option>
              ))}
            </NativeSelect>
          </label>
        )}
        <SummaryList
          items={[
            { label: t("transactions.company"), value: companyName },
            ...(selectedParty
              ? [{ label: t("transactions.director"), value: selectedParty.displayName }]
              : []),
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
            disabled={pending || stale || missingParty}
            onChange={(event) => setConfirmed(event.currentTarget.checked)}
            className="mt-1 accent-foreground"
          />
          {selectedParty
            ? t("transactions.recordLoanConsentForParty", {
                companyName,
                partyName: selectedParty.displayName,
              })
            : t("transactions.recordLoanConsent", { companyName })}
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
            <Button
              variant="primary"
              loading={pending}
              disabled={!confirmed || missingParty}
              onClick={record}
            >
              {t("transactions.confirmLoan")}
            </Button>
          )}
        </div>
      </div>
    </Dialog>
  );
}
