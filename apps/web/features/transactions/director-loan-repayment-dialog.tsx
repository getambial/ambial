"use client";

import { t } from "@/i18n";

import { deserializeMoney } from "@ambial/core/money";
import { useCallback, useEffect, useId, useRef, useState, useTransition } from "react";
import {
  previewDirectorLoanRepaymentAction,
  recordDirectorLoanRepaymentAction,
} from "@/app/app/companies/[companyId]/transactions/actions";
import { MoneyAmount } from "@/components/money/money-amount";
import { Button, Dialog, Feedback, NativeSelect, SummaryList } from "@/components/ui";
import { useOptionalShell } from "@/features/shell/shell-context";
import type { DirectorLoanRepaymentPreview } from "@/lib/loan-repayments";
import { formatDate } from "@/lib/format";
import { defaultCounterpartyForActor, eligibleDirectorLoanParties } from "@/lib/parties";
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
  const shell = useOptionalShell();
  const directorParties = eligibleDirectorLoanParties(shell?.parties ?? []);
  const defaultParty = defaultCounterpartyForActor(shell?.parties ?? [], shell?.currentUserId);
  const [selectedPartyId, setSelectedPartyId] = useState(defaultParty?.id ?? "");
  const selectedParty = directorParties.find((party) => party.id === selectedPartyId) ?? null;
  const selectedPartyInvalid = Boolean(selectedPartyId) && !selectedParty;
  const partiesLoaded = Boolean(shell?.partiesLoaded);
  const noEligibleParties = partiesLoaded && directorParties.length === 0;
  const showPartyPicker =
    directorParties.length > 1 || (directorParties.length > 0 && !selectedParty);
  const awaitingPartySelection = (partiesLoaded || directorParties.length > 0) && !selectedParty;
  const resolvedPartyId = selectedParty?.id ?? "";
  const [preview, setPreview] = useState<DirectorLoanRepaymentPreview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [loading, startLoading] = useTransition();
  const [pending, startRecording] = useTransition();
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const previewRequestId = useRef(0);
  const load = useCallback(() => {
    const reqId = ++previewRequestId.current;
    setError("");
    setPreview(null);
    setConfirmed(false);
    if (awaitingPartySelection) return;
    startLoading(async () => {
      try {
        const result = await previewDirectorLoanRepaymentAction(companyId, {
          transactionId: row.id,
          evidenceHash: row.evidenceHash,
          ...(resolvedPartyId ? { partyId: resolvedPartyId } : {}),
        });
        if (reqId !== previewRequestId.current) return;
        if ("error" in result) {
          setError(result.error);
          setStale(Boolean(result.stale));
        } else {
          setConfirmed(false);
          setPreview(result.data);
        }
      } catch {
        if (reqId !== previewRequestId.current) return;
        setError(t("transactions.repaymentLoadFailed"));
      }
    });
  }, [awaitingPartySelection, companyId, row.id, row.evidenceHash, resolvedPartyId]);
  useEffect(() => load(), [load]);

  const previewMatchesSelection = Boolean(
    preview && !awaitingPartySelection && (!resolvedPartyId || preview.partyId === resolvedPartyId),
  );
  const activePreview = previewMatchesSelection ? preview : null;

  const resolvedPartyName = activePreview?.partyName ?? selectedParty?.displayName ?? null;

  function record() {
    if (!confirmed || !activePreview?.eligible || pending || stale) return;
    setError("");
    startRecording(async () => {
      try {
        const result = await recordDirectorLoanRepaymentAction(companyId, {
          transactionId: row.id,
          evidenceHash: row.evidenceHash,
          expectedBefore: activePreview.before,
          partyId: activePreview.partyId,
          previewToken: activePreview.previewToken,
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
        <p>
          {resolvedPartyName
            ? t("transactions.recordRepaymentEffectForParty", {
                companyName,
                partyName: resolvedPartyName,
              })
            : t("transactions.recordRepaymentEffect", { companyName })}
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
              value={selectedPartyId}
              disabled={pending || stale}
              onChange={(event) => {
                setSelectedPartyId(event.currentTarget.value);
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
            ...(resolvedPartyName
              ? [{ label: t("transactions.director"), value: resolvedPartyName }]
              : []),
            { label: t("transactions.payment"), value: row.description },
            { label: t("transactions.date"), value: formatDate(row.completedDate) },
            ...(activePreview
              ? [
                  {
                    label: resolvedPartyName
                      ? t("transactions.owedToPartyBefore", { partyName: resolvedPartyName })
                      : t("transactions.owedToYouBefore"),
                    value: <MoneyAmount value={deserializeMoney(activePreview.before)} />,
                  },
                  {
                    label: t("transactions.repayment"),
                    value: <MoneyAmount value={deserializeMoney(activePreview.repayment)} />,
                  },
                  {
                    label: resolvedPartyName
                      ? t("transactions.owedToPartyAfter", { partyName: resolvedPartyName })
                      : t("transactions.owedToYouAfter"),
                    value: <MoneyAmount value={deserializeMoney(activePreview.after)} />,
                  },
                ]
              : []),
          ]}
        />
        {loading && <p role="status">{t("transactions.loadingRepaymentBalance")}</p>}
        {activePreview && !activePreview.eligible && (
          <Feedback tone="warning" title={t("transactions.repaymentCannotBeRecorded")}>
            {t("transactions.repaymentBalanceInsufficient")}
          </Feedback>
        )}
        {activePreview?.eligible && (
          <label htmlFor={id} className="flex items-start gap-2 text-body">
            <input
              id={id}
              type="checkbox"
              checked={confirmed}
              disabled={pending || stale}
              onChange={(event) => setConfirmed(event.currentTarget.checked)}
              className="mt-1 accent-foreground"
            />
            {resolvedPartyName
              ? t("transactions.recordRepaymentConsentForParty", {
                  companyName,
                  partyName: resolvedPartyName,
                })
              : t("transactions.recordRepaymentConsent", { companyName })}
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
          ) : !activePreview && !loading && !awaitingPartySelection ? (
            <Button variant="primary" onClick={load}>
              {t("transactions.retryLoadingRepayment")}
            </Button>
          ) : activePreview?.eligible ? (
            <Button variant="primary" loading={pending} disabled={!confirmed} onClick={record}>
              {t("transactions.confirmRepayment")}
            </Button>
          ) : null}
        </div>
      </div>
    </Dialog>
  );
}
