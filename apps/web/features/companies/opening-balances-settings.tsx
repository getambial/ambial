"use client";

import { createMoney, type Currency, deserializeMoney, moneyDecimal } from "@ambial/core/money";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import {
  deleteOpeningBalanceAction,
  saveOpeningBalanceAction,
} from "@/app/app/companies/[companyId]/settings/opening-balance-actions";
import { MoneyAmount } from "@/components/money/money-amount";
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  CardTitle,
  Feedback,
  Input,
  NativeSelect,
} from "@/components/ui";
import { useShell } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import { rich } from "@/i18n/rich";
import { isActionAllowed } from "@/lib/company-capabilities";
import { nativeCurrencies } from "@/lib/currencies";
import { formatDate } from "@/lib/format";
import type {
  OpeningBalance,
  OpeningBalancesData,
  SuggestedWalletOpening,
} from "@/lib/opening-balances";
import { defaultCounterpartyForActor, eligibleDirectorLoanParties } from "@/lib/parties";
import { isDateLocked } from "@/lib/period-locks";

function previousDay(isoDate: string): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

type OpeningSnapshot = {
  id: string | null;
  revision: number | null;
  asOfDate: string;
  amount: string;
};

function walletSnapshotFromSaved(
  wallet: SuggestedWalletOpening,
  saved?: Extract<OpeningBalance, { accountKind: "wallet" }>,
): OpeningSnapshot {
  return {
    id: saved?.id ?? null,
    revision: saved?.revision ?? null,
    asOfDate: saved?.asOfDate ?? previousDay(wallet.earliestDate),
    amount: saved ? moneyDecimal(deserializeMoney(saved.amount)) : "",
  };
}

function WalletOpeningRow({
  companyId,
  wallet,
  saved,
  lockDate,
  canEdit,
  onChanged,
}: {
  companyId: string;
  wallet: SuggestedWalletOpening;
  saved?: Extract<OpeningBalance, { accountKind: "wallet" }>;
  lockDate: string | null;
  canEdit: boolean;
  onChanged: (message: string) => void;
}) {
  const id = useId();
  const router = useRouter();
  const [baseSnapshot, setBaseSnapshot] = useState<OpeningSnapshot>(() =>
    walletSnapshotFromSaved(wallet, saved),
  );
  const [date, setDate] = useState(baseSnapshot.asOfDate);
  const [amount, setAmount] = useState(baseSnapshot.amount);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const operationRef = useRef<{ key: string; id: string } | null>(null);
  const latestSnapshot = walletSnapshotFromSaved(wallet, saved);
  const serverChanged =
    latestSnapshot.id !== baseSnapshot.id || latestSnapshot.revision !== baseSnapshot.revision;
  const isDirty = date !== baseSnapshot.asOfDate || amount !== baseSnapshot.amount;
  const draftStale = serverChanged && isDirty;
  const locked = Boolean(saved && isDateLocked(saved.asOfDate, lockDate));
  const readOnly = !canEdit || locked;

  const latestId = latestSnapshot.id;
  const latestRevision = latestSnapshot.revision;
  const latestAsOfDate = latestSnapshot.asOfDate;
  const latestAmount = latestSnapshot.amount;

  // Automatically adopt newer server state only when the user has no unsaved edits.
  useEffect(() => {
    if (!serverChanged || isDirty) return;
    setBaseSnapshot({
      id: latestId,
      revision: latestRevision,
      asOfDate: latestAsOfDate,
      amount: latestAmount,
    });
    setDate(latestAsOfDate);
    setAmount(latestAmount);
    setError("");
    operationRef.current = null;
  }, [serverChanged, isDirty, latestId, latestRevision, latestAsOfDate, latestAmount]);

  function adoptLatest() {
    setBaseSnapshot(latestSnapshot);
    setDate(latestSnapshot.asOfDate);
    setAmount(latestSnapshot.amount);
    setError("");
    operationRef.current = null;
  }

  function operationIdFor(draftKey: string): string {
    if (operationRef.current?.key === draftKey) return operationRef.current.id;
    const next = { key: draftKey, id: crypto.randomUUID() };
    operationRef.current = next;
    return next.id;
  }

  async function save() {
    if (pending || readOnly || draftStale) return;
    setPending(true);
    setError("");
    const draftKey = JSON.stringify([baseSnapshot.id, baseSnapshot.revision, date, amount.trim()]);
    const result = await saveOpeningBalanceAction(companyId, {
      accountKind: "wallet",
      provider: wallet.provider,
      account: wallet.account,
      currency: wallet.currency,
      amount,
      asOfDate: date,
      expectedId: baseSnapshot.id,
      expectedRevision: baseSnapshot.revision,
      operationId: operationIdFor(draftKey),
    });
    setPending(false);
    if ("error" in result) setError(result.error);
    else {
      const next: OpeningSnapshot = {
        id: result.data.id,
        revision: result.data.revision,
        asOfDate: result.data.asOfDate,
        amount: moneyDecimal(deserializeMoney(result.data.amount)),
      };
      setBaseSnapshot(next);
      setDate(next.asOfDate);
      setAmount(next.amount);
      operationRef.current = null;
      onChanged(t("company.openingSaved"));
      router.refresh();
    }
  }

  async function remove() {
    if (!saved || pending || readOnly || draftStale || baseSnapshot.id !== saved.id) return;
    setPending(true);
    setError("");
    const result = await deleteOpeningBalanceAction(
      companyId,
      baseSnapshot.id,
      baseSnapshot.revision ?? saved.revision,
    );
    setPending(false);
    if ("error" in result) setError(result.error);
    else {
      const cleared: OpeningSnapshot = {
        id: null,
        revision: null,
        asOfDate: previousDay(wallet.earliestDate),
        amount: "",
      };
      setBaseSnapshot(cleared);
      setDate(cleared.asOfDate);
      setAmount("");
      operationRef.current = null;
      onChanged(t("company.openingRemoved"));
      router.refresh();
    }
  }

  return (
    <div className="grid gap-3 rounded-md border border-border p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-body font-medium text-foreground">
            {wallet.account} · {wallet.currency}
          </p>
          {wallet.impliedOpening && (
            <p className="text-caption text-muted-foreground">
              {rich("company.openingImplied", {
                date: formatDate(wallet.earliestDate),
                amount: <MoneyAmount value={deserializeMoney(wallet.impliedOpening)} />,
              })}
            </p>
          )}
        </div>
        <div className="flex items-center gap-2">
          {locked && lockDate && (
            <Badge tone="neutral">
              {t("company.lockDateBannerTitle", { date: formatDate(lockDate) })}
            </Badge>
          )}
          {!readOnly && wallet.impliedOpening && (
            <Button
              type="button"
              size="xs"
              variant="secondary"
              disabled={pending || draftStale}
              onClick={() => {
                setDate(previousDay(wallet.earliestDate));
                if (wallet.impliedOpening) {
                  setAmount(moneyDecimal(deserializeMoney(wallet.impliedOpening)));
                }
              }}
            >
              {t("company.useImpliedBalance")}
            </Button>
          )}
        </div>
      </div>
      {draftStale && (
        <Feedback tone="warning" title={t("company.openingBalanceStaleWarning")}>
          <Button type="button" size="xs" variant="secondary" onClick={adoptLatest}>
            {t("company.loadLatestOpeningBalance")}
          </Button>
        </Feedback>
      )}
      <div className="grid gap-3 sm:grid-cols-[160px_minmax(0,1fr)_auto] sm:items-end">
        <div className="grid gap-1">
          <label htmlFor={`${id}-date`} className="text-caption font-medium">
            {t("company.openingDate")}
          </label>
          <Input
            id={`${id}-date`}
            type="date"
            value={date}
            disabled={pending || readOnly || draftStale}
            onChange={(event) => setDate(event.currentTarget.value)}
          />
        </div>
        <div className="grid gap-1">
          <label htmlFor={`${id}-amount`} className="text-caption font-medium">
            {t("company.openingAmount")} ({wallet.currency})
          </label>
          <Input
            id={`${id}-amount`}
            inputMode="decimal"
            placeholder={moneyDecimal(createMoney(0n, wallet.currency))}
            value={amount}
            disabled={pending || readOnly || draftStale}
            onChange={(event) => setAmount(event.currentTarget.value)}
          />
        </div>
        {canEdit && (
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="primary"
              loading={pending}
              disabled={locked || draftStale || !amount.trim() || !date}
              onClick={() => void save()}
            >
              {t("company.saveOpeningBalance")}
            </Button>
            {saved && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={pending || locked || draftStale}
                onClick={() => void remove()}
              >
                {t("company.removeOpeningBalance")}
              </Button>
            )}
          </div>
        )}
      </div>
      {error && <Feedback tone="danger" title={error} />}
    </div>
  );
}

export function OpeningBalancesSettings({
  data,
  supportsDirectorLoan,
}: {
  data: OpeningBalancesData;
  supportsDirectorLoan: boolean;
}) {
  const { company, capabilities, parties, partiesLoaded, currentUserId } = useShell();
  const companyId = company.id;
  const lockDate = company.lockDate ?? null;
  const canManageOpeningBalances = isActionAllowed(capabilities.settings.edit);
  const canEditDirectorLoan = supportsDirectorLoan && canManageOpeningBalances;
  const router = useRouter();
  const id = useId();
  const directorParties = eligibleDirectorLoanParties(parties);
  const defaultParty = defaultCounterpartyForActor(parties, currentUserId);
  const noEligibleParties = partiesLoaded && directorParties.length === 0;
  const showPartyPicker =
    directorParties.length > 1 || (directorParties.length > 0 && !defaultParty);
  const [dlPartyId, setDlPartyId] = useState(defaultParty?.id ?? "");
  const selectedParty = directorParties.find((party) => party.id === dlPartyId) ?? null;
  const missingParty = (partiesLoaded || directorParties.length > 0) && !selectedParty;
  const [notice, setNotice] = useState("");
  const [dlCurrency, setDlCurrency] = useState<Currency>(company.reportingCurrency ?? "GBP");
  const [dlDate, setDlDate] = useState(
    data.wallets[0]
      ? previousDay(data.wallets[0].earliestDate)
      : new Date().toISOString().slice(0, 10),
  );
  const [dlAmount, setDlAmount] = useState("");
  const [dlPending, setDlPending] = useState(false);
  const [dlError, setDlError] = useState("");
  const dlOperationRef = useRef<{ key: string; id: string } | null>(null);

  const walletBalances = data.balances.filter(
    (item): item is Extract<OpeningBalance, { accountKind: "wallet" }> =>
      item.accountKind === "wallet",
  );
  const directorBalances = data.balances.filter(
    (item): item is Extract<OpeningBalance, { accountKind: "director-loan" }> =>
      item.accountKind === "director-loan",
  );

  const currentDirectorTarget = directorBalances.find(
    (item) =>
      item.currency === dlCurrency && (selectedParty ? item.partyId === selectedParty.id : true),
  );
  const [dlReviewedTarget, setDlReviewedTarget] = useState<{
    partyKey: string;
    currency: Currency;
    id: string | null;
    revision: number | null;
  }>(() => ({
    partyKey: selectedParty?.id ?? "",
    currency: dlCurrency,
    id: currentDirectorTarget?.id ?? null,
    revision: currentDirectorTarget?.revision ?? null,
  }));

  const currentPartyKey = selectedParty?.id ?? "";
  const targetSelectionChanged =
    dlReviewedTarget.partyKey !== currentPartyKey || dlReviewedTarget.currency !== dlCurrency;
  const dlServerChanged =
    !targetSelectionChanged &&
    ((currentDirectorTarget?.id ?? null) !== dlReviewedTarget.id ||
      (currentDirectorTarget?.revision ?? null) !== dlReviewedTarget.revision);
  const dlDraftStale = dlServerChanged && dlAmount.trim().length > 0;

  useEffect(() => {
    if (!targetSelectionChanged && (!dlServerChanged || dlAmount.trim().length > 0)) return;
    setDlReviewedTarget({
      partyKey: currentPartyKey,
      currency: dlCurrency,
      id: currentDirectorTarget?.id ?? null,
      revision: currentDirectorTarget?.revision ?? null,
    });
    dlOperationRef.current = null;
  }, [
    targetSelectionChanged,
    dlServerChanged,
    dlAmount,
    currentPartyKey,
    dlCurrency,
    currentDirectorTarget?.id,
    currentDirectorTarget?.revision,
  ]);

  function adoptLatestDirectorTarget() {
    setDlReviewedTarget({
      partyKey: currentPartyKey,
      currency: dlCurrency,
      id: currentDirectorTarget?.id ?? null,
      revision: currentDirectorTarget?.revision ?? null,
    });
    setDlAmount("");
    setDlError("");
    dlOperationRef.current = null;
  }

  function dlOperationIdFor(draftKey: string): string {
    if (dlOperationRef.current?.key === draftKey) return dlOperationRef.current.id;
    const next = { key: draftKey, id: crypto.randomUUID() };
    dlOperationRef.current = next;
    return next.id;
  }

  async function saveDirectorLoan() {
    if (dlPending || missingParty || !canEditDirectorLoan || dlDraftStale) return;
    setDlPending(true);
    setDlError("");
    const draftKey = JSON.stringify([
      selectedParty?.id ?? null,
      dlCurrency,
      dlReviewedTarget.id,
      dlReviewedTarget.revision,
      dlDate,
      dlAmount.trim(),
    ]);
    const result = await saveOpeningBalanceAction(companyId, {
      accountKind: "director-loan",
      currency: dlCurrency,
      amount: dlAmount,
      asOfDate: dlDate,
      ...(selectedParty ? { partyId: selectedParty.id } : {}),
      expectedId: dlReviewedTarget.id,
      expectedRevision: dlReviewedTarget.revision,
      operationId: dlOperationIdFor(draftKey),
    });
    setDlPending(false);
    if ("error" in result) setDlError(result.error);
    else {
      setDlReviewedTarget({
        partyKey: currentPartyKey,
        currency: dlCurrency,
        id: result.data.id,
        revision: result.data.revision,
      });
      setDlAmount("");
      dlOperationRef.current = null;
      setNotice(t("company.openingSaved"));
      router.refresh();
    }
  }

  async function removeDirectorLoan(balanceId: string, revision: number) {
    if (dlPending || !canEditDirectorLoan) return;
    setDlPending(true);
    setDlError("");
    const result = await deleteOpeningBalanceAction(companyId, balanceId, revision);
    setDlPending(false);
    if ("error" in result) setDlError(result.error);
    else {
      if (dlReviewedTarget.id === balanceId) {
        setDlReviewedTarget({
          partyKey: currentPartyKey,
          currency: dlCurrency,
          id: null,
          revision: null,
        });
      }
      dlOperationRef.current = null;
      setNotice(t("company.openingRemoved"));
      router.refresh();
    }
  }

  return (
    <Card id="opening-balances" className="mt-4 scroll-mt-20">
      <CardHeader>
        <CardTitle>{t("company.openingBalances")}</CardTitle>
      </CardHeader>
      <CardBody className="grid gap-5">
        <p className="text-caption text-muted-foreground">
          {supportsDirectorLoan
            ? t("company.openingBalancesHelp")
            : t("company.openingBalancesHelpSimple")}
        </p>
        {notice && <Feedback tone="success" title={notice} />}
        <div className="grid gap-3">
          <h3 className="text-body font-medium">{t("company.walletOpeningBalances")}</h3>
          {data.wallets.length > 0 ? (
            data.wallets.map((wallet) => {
              const saved = walletBalances.find(
                (item) =>
                  item.provider === wallet.provider &&
                  item.account === wallet.account &&
                  item.currency === wallet.currency,
              );
              return (
                <WalletOpeningRow
                  key={`${wallet.provider}:${wallet.account}:${wallet.currency}`}
                  companyId={companyId}
                  wallet={wallet}
                  saved={saved}
                  lockDate={lockDate}
                  canEdit={canManageOpeningBalances}
                  onChanged={setNotice}
                />
              );
            })
          ) : (
            <p className="text-caption text-muted-foreground">{t("company.noWalletsForOpening")}</p>
          )}
        </div>
        {(supportsDirectorLoan || directorBalances.length > 0) && (
          <div className="grid gap-3 border-t border-border pt-4">
            <div>
              <h3 className="text-body font-medium">{t("company.directorLoanOpening")}</h3>
              <p className="mt-0.5 text-caption text-muted-foreground">
                {t("company.directorLoanOpeningHint")}
              </p>
            </div>
            {directorBalances.length > 0 && (
              <ul className="divide-y divide-border rounded-md border border-border">
                {directorBalances.map((item) => {
                  const itemLocked = isDateLocked(item.asOfDate, lockDate);
                  return (
                    <li
                      key={item.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                    >
                      <div>
                        <p className="text-body font-medium">
                          {item.partyName ? `${item.partyName} · ` : ""}
                          <MoneyAmount value={deserializeMoney(item.amount)} />
                        </p>
                        <p className="text-caption text-muted-foreground">
                          {t("company.asAtOpeningDate", { date: formatDate(item.asOfDate) })}
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        {itemLocked && lockDate && (
                          <Badge tone="neutral">
                            {t("company.lockDateBannerTitle", { date: formatDate(lockDate) })}
                          </Badge>
                        )}
                        {canEditDirectorLoan && (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            disabled={dlPending || itemLocked}
                            onClick={() => void removeDirectorLoan(item.id, item.revision)}
                          >
                            {t("company.removeOpeningBalance")}
                          </Button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
            {canEditDirectorLoan && noEligibleParties && (
              <Feedback tone="warning" title={t("company.noEligibleDirectorsOpeningHelp")} />
            )}
            {canEditDirectorLoan && dlDraftStale && (
              <Feedback tone="warning" title={t("company.openingBalanceStaleWarning")}>
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  onClick={adoptLatestDirectorTarget}
                >
                  {t("company.loadLatestOpeningBalance")}
                </Button>
              </Feedback>
            )}
            {canEditDirectorLoan && !noEligibleParties && (
              <div className="grid gap-3 sm:flex sm:flex-wrap sm:items-end">
                {showPartyPicker && (
                  <div className="grid gap-1 sm:min-w-[180px]">
                    <label htmlFor={`${id}-dl-party`} className="text-caption font-medium">
                      {t("company.directorLoanOpeningParty")}
                    </label>
                    <NativeSelect
                      id={`${id}-dl-party`}
                      value={dlPartyId}
                      disabled={dlPending}
                      onChange={(event) => setDlPartyId(event.currentTarget.value)}
                    >
                      <option value="">{t("company.chooseDirector")}</option>
                      {directorParties.map((party) => (
                        <option key={party.id} value={party.id}>
                          {party.displayName}
                        </option>
                      ))}
                    </NativeSelect>
                  </div>
                )}
                <div className="grid gap-1 sm:w-[100px]">
                  <label htmlFor={`${id}-dl-currency`} className="text-caption font-medium">
                    {t("company.currency")}
                  </label>
                  <NativeSelect
                    id={`${id}-dl-currency`}
                    value={dlCurrency}
                    disabled={dlPending}
                    onChange={(event) => setDlCurrency(event.currentTarget.value as Currency)}
                  >
                    {nativeCurrencies.map((code) => (
                      <option key={code} value={code}>
                        {code}
                      </option>
                    ))}
                  </NativeSelect>
                </div>
                <div className="grid gap-1 sm:w-[160px]">
                  <label htmlFor={`${id}-dl-date`} className="text-caption font-medium">
                    {t("company.openingDate")}
                  </label>
                  <Input
                    id={`${id}-dl-date`}
                    type="date"
                    value={dlDate}
                    disabled={dlPending || dlDraftStale}
                    onChange={(event) => setDlDate(event.currentTarget.value)}
                  />
                </div>
                <div className="grid min-w-[140px] flex-1 gap-1">
                  <label htmlFor={`${id}-dl-amount`} className="text-caption font-medium">
                    {t("company.openingAmount")}
                  </label>
                  <Input
                    id={`${id}-dl-amount`}
                    inputMode="decimal"
                    placeholder={moneyDecimal(createMoney(0n, dlCurrency))}
                    value={dlAmount}
                    disabled={dlPending || dlDraftStale}
                    onChange={(event) => setDlAmount(event.currentTarget.value)}
                  />
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  loading={dlPending}
                  disabled={!dlAmount.trim() || !dlDate || missingParty || dlDraftStale}
                  onClick={() => void saveDirectorLoan()}
                >
                  {t("company.saveOpeningBalance")}
                </Button>
              </div>
            )}
            {dlError && <Feedback tone="danger" title={dlError} />}
          </div>
        )}
      </CardBody>
    </Card>
  );
}
