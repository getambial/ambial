"use client";

import { createMoney, type Currency, deserializeMoney, moneyDecimal } from "@ambial/core/money";
import { useRouter } from "next/navigation";
import { useId, useState } from "react";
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

function WalletOpeningRow({
  companyId,
  wallet,
  saved,
  lockDate,
  onChanged,
}: {
  companyId: string;
  wallet: SuggestedWalletOpening;
  saved?: Extract<OpeningBalance, { accountKind: "wallet" }>;
  lockDate: string | null;
  onChanged: (message: string) => void;
}) {
  const id = useId();
  const router = useRouter();
  const [date, setDate] = useState(saved?.asOfDate ?? previousDay(wallet.earliestDate));
  const [amount, setAmount] = useState(saved ? moneyDecimal(deserializeMoney(saved.amount)) : "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const locked = Boolean(saved && isDateLocked(saved.asOfDate, lockDate));

  async function save() {
    if (pending) return;
    setPending(true);
    setError("");
    const result = await saveOpeningBalanceAction(companyId, {
      accountKind: "wallet",
      provider: wallet.provider,
      account: wallet.account,
      currency: wallet.currency,
      amount,
      asOfDate: date,
      expectedRevision: saved?.revision ?? null,
    });
    setPending(false);
    if ("error" in result) setError(result.error);
    else {
      onChanged(t("company.openingSaved"));
      router.refresh();
    }
  }

  async function remove() {
    if (!saved || pending) return;
    setPending(true);
    setError("");
    const result = await deleteOpeningBalanceAction(companyId, saved.id, saved.revision);
    setPending(false);
    if ("error" in result) setError(result.error);
    else {
      setAmount("");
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
          {!locked && wallet.impliedOpening && (
            <Button
              type="button"
              size="xs"
              variant="secondary"
              disabled={pending}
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
      <div className="grid gap-3 sm:grid-cols-[160px_minmax(0,1fr)_auto] sm:items-end">
        <div className="grid gap-1">
          <label htmlFor={`${id}-date`} className="text-caption font-medium">
            {t("company.openingDate")}
          </label>
          <Input
            id={`${id}-date`}
            type="date"
            value={date}
            disabled={pending || locked}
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
            disabled={pending || locked}
            onChange={(event) => setAmount(event.currentTarget.value)}
          />
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="primary"
            loading={pending}
            disabled={locked || !amount.trim() || !date}
            onClick={() => void save()}
          >
            {t("company.saveOpeningBalance")}
          </Button>
          {saved && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={pending || locked}
              onClick={() => void remove()}
            >
              {t("company.removeOpeningBalance")}
            </Button>
          )}
        </div>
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
  const { company, parties, partiesLoaded, currentUserId } = useShell();
  const companyId = company.id;
  const lockDate = company.lockDate ?? null;
  const router = useRouter();
  const id = useId();
  const directorParties = eligibleDirectorLoanParties(parties);
  const defaultParty = defaultCounterpartyForActor(parties, currentUserId);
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

  const walletBalances = data.balances.filter(
    (item): item is Extract<OpeningBalance, { accountKind: "wallet" }> =>
      item.accountKind === "wallet",
  );
  const directorBalances = data.balances.filter(
    (item): item is Extract<OpeningBalance, { accountKind: "director-loan" }> =>
      item.accountKind === "director-loan",
  );

  async function saveDirectorLoan() {
    if (dlPending || missingParty) return;
    setDlPending(true);
    setDlError("");
    const existingForTarget = directorBalances.find(
      (item) =>
        item.currency === dlCurrency && (selectedParty ? item.partyId === selectedParty.id : true),
    );
    const result = await saveOpeningBalanceAction(companyId, {
      accountKind: "director-loan",
      currency: dlCurrency,
      amount: dlAmount,
      asOfDate: dlDate,
      ...(selectedParty ? { partyId: selectedParty.id } : {}),
      expectedRevision: existingForTarget?.revision ?? null,
    });
    setDlPending(false);
    if ("error" in result) setDlError(result.error);
    else {
      setDlAmount("");
      setNotice(t("company.openingSaved"));
      router.refresh();
    }
  }

  async function removeDirectorLoan(balanceId: string, revision: number) {
    if (dlPending) return;
    setDlPending(true);
    setDlError("");
    const result = await deleteOpeningBalanceAction(companyId, balanceId, revision);
    setDlPending(false);
    if ("error" in result) setDlError(result.error);
    else {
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
                  key={`${wallet.provider}:${wallet.account}:${wallet.currency}:${saved?.id ?? "new"}`}
                  companyId={companyId}
                  wallet={wallet}
                  saved={saved}
                  lockDate={lockDate}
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
                        {supportsDirectorLoan && (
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
            {supportsDirectorLoan && (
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
                    disabled={dlPending}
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
                    disabled={dlPending}
                    onChange={(event) => setDlAmount(event.currentTarget.value)}
                  />
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  loading={dlPending}
                  disabled={!dlAmount.trim() || !dlDate || missingParty}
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
