"use client";

import {
  createMoney,
  type Currency,
  deserializeMoney,
  isCurrency,
  moneyDecimal,
  parseMoney,
  serializeMoney,
} from "@ambial/core/money";
import { nativeCurrencies, rescaleExactDecimalInput } from "@/lib/currencies";
import { useId, useState, type FormEvent } from "react";
import { recordPersonalExpenseAction } from "@/app/app/companies/[companyId]/transactions/personal-expense-actions";
import { Button, Dialog, Feedback, NativeSelect, SummaryList, TextField } from "@/components/ui";
import { MoneyAmount } from "@/components/money/money-amount";
import { ReceiptPreview } from "@/features/documents/receipt-preview";
import { useOptionalShell } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import { rich } from "@/i18n/rich";
import { canRecordVatOn, isActionAllowed } from "@/lib/company-capabilities";
import type { ExpenseCategoryChoice } from "@/lib/expenses";
import { formatDate } from "@/lib/format";
import { defaultCounterpartyForActor, eligibleDirectorLoanParties } from "@/lib/parties";
import { isDateLocked } from "@/lib/period-locks";
import type { PersonalExpense, RecordPersonalExpenseInput } from "@/lib/personal-expenses";
import type { Receipt } from "@/lib/receipts";
import { getCountryVatRates } from "@/lib/vat";

export function PersonalExpenseDialog({
  companyId,
  companyName,
  categories,
  receipt,
  onClose,
  onRecorded,
}: {
  companyId: string;
  companyName: string;
  categories: ExpenseCategoryChoice[];
  receipt?: Receipt;
  onClose: () => void;
  onRecorded: (expense: PersonalExpense) => void;
}) {
  const id = useId();
  const shell = useOptionalShell();
  const lockDate = shell?.company.lockDate ?? null;
  const directorParties = eligibleDirectorLoanParties(shell?.parties ?? []);
  const defaultParty = defaultCounterpartyForActor(shell?.parties ?? [], shell?.currentUserId);
  const partiesLoaded = Boolean(shell?.partiesLoaded);
  const noEligibleParties = partiesLoaded && directorParties.length === 0;
  const today = new Date().toISOString().slice(0, 10);
  const extracted = receipt?.extracted;
  const extractedCurrency = extracted?.total
    ? nativeCurrencies.find((value) => value === extracted.total?.currency)
    : undefined;
  const extractedAmount =
    extracted?.total && extractedCurrency && BigInt(extracted.total.minorUnits) > 0n
      ? moneyDecimal(deserializeMoney(extracted.total))
      : "";
  const hasPrefill = Boolean(
    extracted?.supplier || (extracted?.date && extracted.date <= today) || extractedAmount,
  );
  const [proposal, setProposal] = useState<{
    input: RecordPersonalExpenseInput;
    partyName: string | null;
  } | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [error, setError] = useState("");
  const [fields, setFields] = useState({
    supplier: extracted?.supplier ?? "",
    date: extracted?.date && extracted.date <= today ? extracted.date : today,
    amount: extractedAmount,
    currency: (extractedCurrency ?? shell?.company.reportingCurrency ?? "GBP") as string,
    category: "",
    vatRateId: "",
    purpose: "",
    partyId: defaultParty?.id ?? "",
  });
  const selectedParty = directorParties.find((party) => party.id === fields.partyId) ?? null;
  const selectedPartyInvalid = Boolean(fields.partyId) && !selectedParty;
  const showPartyPicker =
    directorParties.length > 1 || (directorParties.length > 0 && !selectedParty);
  const dateVatEligible = shell
    ? canRecordVatOn(shell.company, fields.date, shell.capabilities.role)
    : false;
  const vatUnavailableBeforeRegistration = Boolean(
    shell &&
      isActionAllowed(shell.capabilities.vat.record) &&
      !dateVatEligible &&
      shell.company.vatSettings?.effectiveFrom &&
      fields.date &&
      fields.date < shell.company.vatSettings.effectiveFrom,
  );
  const vatRates = dateVatEligible
    ? getCountryVatRates(shell?.company.businessProfile?.countryCode)
    : [];

  function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    const category = categories.find((item) => item.id === fields.category);
    if (
      !category ||
      !fields.supplier.trim() ||
      !fields.purpose.trim() ||
      ((partiesLoaded || directorParties.length > 0) && !selectedParty)
    ) {
      setError(t("personal.validation"));
      return;
    }
    const date = new Date(`${fields.date}T00:00:00Z`);
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(fields.date) ||
      !Number.isFinite(date.getTime()) ||
      date.toISOString().slice(0, 10) !== fields.date ||
      fields.date.startsWith("0000") ||
      fields.date > today
    ) {
      setError(t("personal.dateInvalid"));
      return;
    }
    if (lockDate && isDateLocked(fields.date, lockDate)) {
      setError(t("personal.dateLocked", { date: formatDate(lockDate) }));
      return;
    }
    try {
      const currency = nativeCurrencies.find((value) => value === fields.currency);
      if (!currency) throw new Error();
      const amount = parseMoney(fields.amount.trim(), currency);
      if (amount.minorUnits <= 0n) throw new Error();
      setProposal({
        partyName: selectedParty?.displayName ?? null,
        input: {
          approvalId: crypto.randomUUID(),
          supplier: fields.supplier.trim(),
          date: fields.date,
          amount: serializeMoney(amount),
          category: category.id,
          categoryName: category.name,
          purpose: fields.purpose.trim(),
          receiptId: receipt?.id ?? null,
          ...(selectedParty ? { partyId: selectedParty.id } : {}),
          ...(dateVatEligible && fields.vatRateId ? { vatRateId: fields.vatRateId } : {}),
        },
      });
      setConfirmed(false);
    } catch {
      setError(t("personal.amountInvalid"));
    }
  }

  const proposalParty = proposal?.input.partyId
    ? (directorParties.find((party) => party.id === proposal.input.partyId) ?? null)
    : selectedParty;
  const proposalPartyInvalid = Boolean(proposal?.input.partyId) && !proposalParty;
  const proposalLocked = Boolean(
    proposal && lockDate && isDateLocked(proposal.input.date, lockDate),
  );
  const proposalBlocked = proposalPartyInvalid || proposalLocked;
  const proposalPartyName = proposalParty?.displayName ?? proposal?.partyName ?? null;

  async function record() {
    if (!proposal || !confirmed || pending || proposalBlocked) return;
    setPending(true);
    setError("");
    try {
      const result = await recordPersonalExpenseAction(companyId, proposal.input);
      if ("error" in result) setError(result.error);
      else onRecorded(result.data);
    } catch {
      setAttempted(true);
      setError(t("personal.uncertain"));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog
      eyebrow={companyName}
      title={t(proposal ? "personal.reviewTitle" : "personal.title")}
      onClose={() => {
        if (!pending) onClose();
      }}
    >
      <div className="grid gap-5 p-6">
        {receipt && <ReceiptPreview companyId={companyId} receipt={receipt} />}
        {proposal ? (
          <>
            {proposalPartyInvalid && (
              <Feedback tone="warning" title={t("company.selectedDirectorNoLongerActive")} />
            )}
            {proposalLocked && lockDate && (
              <Feedback
                tone="warning"
                title={t("personal.dateLocked", { date: formatDate(lockDate) })}
              />
            )}
            <p>
              {proposalPartyName
                ? rich("personal.effectForParty", {
                    amount: <MoneyAmount value={deserializeMoney(proposal.input.amount)} />,
                    category: proposal.input.categoryName,
                    companyName,
                    partyName: proposalPartyName,
                  })
                : rich("personal.effect", {
                    amount: <MoneyAmount value={deserializeMoney(proposal.input.amount)} />,
                    category: proposal.input.categoryName,
                    companyName,
                  })}
            </p>
            <SummaryList
              items={[
                { label: t("personal.company"), value: companyName },
                { label: t("personal.supplier"), value: proposal.input.supplier },
                { label: t("personal.date"), value: formatDate(proposal.input.date) },
                { label: t("personal.purpose"), value: proposal.input.purpose },
                {
                  label: t("personal.paidBy"),
                  value: proposalPartyName
                    ? t("personal.paidByParty", { partyName: proposalPartyName })
                    : t("personal.personalFunds"),
                },
                ...(proposal.input.vatRateId
                  ? [
                      {
                        label: t("personal.vatRate"),
                        value:
                          vatRates.find((rate) => rate.id === proposal.input.vatRateId)?.name ??
                          proposal.input.vatRateId,
                      },
                    ]
                  : []),
                {
                  label: t("personal.receipt"),
                  value: receipt?.fileName ?? t("personal.noReceipt"),
                },
              ]}
            />
            {!proposal.input.vatRateId && (
              <p className="text-caption text-muted-foreground">{t("personal.noVat")}</p>
            )}
            <label htmlFor={`${id}-confirm`} className="flex items-start gap-2 text-body">
              <input
                id={`${id}-confirm`}
                type="checkbox"
                className="mt-1 accent-foreground"
                checked={confirmed}
                disabled={pending || proposalBlocked}
                onChange={(event) => setConfirmed(event.currentTarget.checked)}
              />
              {proposalPartyName
                ? t("personal.consentForParty", {
                    companyName,
                    partyName: proposalPartyName,
                  })
                : t("personal.consent", { companyName })}
            </label>
            {error && (
              <Feedback tone="danger" title={t("personal.failed")}>
                {error}
              </Feedback>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              {!attempted && (
                <Button
                  onClick={() => {
                    setProposal(null);
                    setError("");
                  }}
                >
                  {t("personal.edit")}
                </Button>
              )}
              <Button
                variant="primary"
                loading={pending}
                disabled={!confirmed || proposalBlocked}
                onClick={record}
              >
                {t("personal.record")}
              </Button>
            </div>
          </>
        ) : (
          <form onSubmit={review} className="grid gap-4">
            {noEligibleParties && (
              <Feedback tone="warning" title={t("transactions.noEligibleDirectorsTitle")}>
                <p>{t("transactions.noEligibleDirectorsHelp")}</p>
              </Feedback>
            )}
            {hasPrefill && extracted && (
              <p className="rounded-md border border-border bg-subtle/60 px-3 py-2 text-caption text-muted-foreground">
                {extracted.source === "pdf-text"
                  ? t("personal.prefilledFromReceiptPdf")
                  : t("personal.prefilledFromReceiptFilename")}
              </p>
            )}
            <TextField
              id={`${id}-supplier`}
              label={t("personal.supplier")}
              placeholder={t("personal.supplierPlaceholder")}
              value={fields.supplier}
              maxLength={200}
              required
              onChange={(event) => setFields({ ...fields, supplier: event.currentTarget.value })}
            />
            {selectedPartyInvalid && directorParties.length > 0 && (
              <Feedback tone="warning" title={t("company.selectedDirectorNoLongerActive")} />
            )}
            {showPartyPicker && (
              <label className="grid gap-2 text-body font-medium" htmlFor={`${id}-party`}>
                {t("personal.paidBy")}
                <NativeSelect
                  id={`${id}-party`}
                  value={fields.partyId}
                  required
                  onChange={(event) => setFields({ ...fields, partyId: event.currentTarget.value })}
                >
                  <option value="">{t("personal.choosePaidBy")}</option>
                  {directorParties.map((party) => (
                    <option key={party.id} value={party.id}>
                      {party.displayName}
                    </option>
                  ))}
                </NativeSelect>
              </label>
            )}
            <TextField
              id={`${id}-date`}
              type="date"
              label={t("personal.date")}
              value={fields.date}
              max={today}
              required
              onChange={(event) => {
                const nextDate = event.currentTarget.value;
                const nextEligible = shell
                  ? canRecordVatOn(shell.company, nextDate, shell.capabilities.role)
                  : false;
                setFields({
                  ...fields,
                  date: nextDate,
                  vatRateId: nextEligible ? fields.vatRateId : "",
                });
              }}
            />
            <div className="grid grid-cols-[minmax(0,1fr)_100px] gap-3">
              <TextField
                id={`${id}-amount`}
                label={t("personal.amount")}
                inputMode="decimal"
                placeholder={
                  isCurrency(fields.currency)
                    ? moneyDecimal(createMoney(0n, fields.currency))
                    : "0.00"
                }
                value={fields.amount}
                required
                onChange={(event) => setFields({ ...fields, amount: event.currentTarget.value })}
              />
              <label
                className="grid content-start gap-2 text-body font-medium"
                htmlFor={`${id}-currency`}
              >
                {t("personal.currency")}
                <NativeSelect
                  id={`${id}-currency`}
                  value={fields.currency}
                  onChange={(event) => {
                    const nextCurrency = event.currentTarget.value as Currency;
                    setFields({
                      ...fields,
                      currency: nextCurrency,
                      amount: isCurrency(nextCurrency)
                        ? rescaleExactDecimalInput(fields.amount, nextCurrency)
                        : fields.amount,
                    });
                  }}
                >
                  {nativeCurrencies.map((currency) => (
                    <option key={currency} value={currency}>
                      {currency}
                    </option>
                  ))}
                </NativeSelect>
              </label>
            </div>
            <label className="grid gap-2 text-body font-medium" htmlFor={`${id}-category`}>
              {t("personal.category")}
              <NativeSelect
                id={`${id}-category`}
                value={fields.category}
                required
                onChange={(event) => setFields({ ...fields, category: event.currentTarget.value })}
              >
                <option value="">{t("personal.chooseCategory")}</option>
                {categories.map((category) => (
                  <option key={category.id} value={category.id}>
                    {category.name}
                  </option>
                ))}
              </NativeSelect>
            </label>
            {!categories.length && (
              <p className="text-caption text-muted-foreground">
                {t("personal.categoriesRequired")}
              </p>
            )}
            {vatRates.length > 0 ? (
              <label className="grid gap-2 text-body font-medium" htmlFor={`${id}-vat-rate`}>
                {t("personal.vatRate")}
                <NativeSelect
                  id={`${id}-vat-rate`}
                  value={fields.vatRateId}
                  onChange={(event) =>
                    setFields({ ...fields, vatRateId: event.currentTarget.value })
                  }
                >
                  <option value="">{t("personal.chooseVatRate")}</option>
                  {vatRates.map((rate) => (
                    <option key={rate.id} value={rate.id}>
                      {rate.name}
                    </option>
                  ))}
                </NativeSelect>
              </label>
            ) : vatUnavailableBeforeRegistration && shell?.company.vatSettings?.effectiveFrom ? (
              <p className="text-caption text-muted-foreground">
                {t("personal.vatUnavailableBeforeRegistration", {
                  date: formatDate(shell.company.vatSettings.effectiveFrom),
                })}
              </p>
            ) : null}
            <TextField
              id={`${id}-purpose`}
              label={t("personal.purpose")}
              placeholder={t("personal.purposePlaceholder")}
              value={fields.purpose}
              maxLength={1000}
              required
              onChange={(event) => setFields({ ...fields, purpose: event.currentTarget.value })}
            />
            {!receipt && (
              <p className="text-caption text-muted-foreground">{t("personal.receiptOptional")}</p>
            )}
            {error && <Feedback tone="danger" title={error} />}
            <div className="flex flex-wrap justify-end gap-2">
              <Button onClick={onClose}>{t("personal.cancel")}</Button>
              <Button type="submit" variant="primary" disabled={!categories.length}>
                {t("personal.review")}
              </Button>
            </div>
          </form>
        )}
      </div>
    </Dialog>
  );
}
