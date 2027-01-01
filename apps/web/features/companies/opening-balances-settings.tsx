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
import { statementProviderLabel } from "@/lib/provider-label";

export function formatOpeningWalletSubtitle(
  wallet: SuggestedWalletOpening,
  duplicateName: boolean,
): string | null {
  const sources = wallet.sources ?? [];
  const sourceSummary =
    sources.length > 1
      ? sources.map((src) => `${statementProviderLabel(src.provider)}: ${src.account}`).join(", ")
      : sources[0]
        ? `${statementProviderLabel(sources[0].provider)} · ${sources[0].account}`
        : `${statementProviderLabel(wallet.provider)} · ${wallet.account}`;
  const parts: string[] = [];
  if (
    duplicateName ||
    sources.length > 1 ||
    (sources[0] && sources[0].account !== wallet.account)
  ) {
    parts.push(sourceSummary);
  }
  if (!wallet.impliedOpening && duplicateName) {
    parts.push(`First transaction ${formatDate(wallet.earliestDate)}`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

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

type WalletBalance = Extract<OpeningBalance, { accountKind: "wallet" }>;
type DirectorLoanBalance = Extract<OpeningBalance, { accountKind: "director-loan" }>;

/**
 * Monotonic per-target reconciliation state that retains highest seen revisions per balance ID
 * and explicitly removed balance IDs across refresh catch-up and recreation, preventing delayed
 * older snapshots or superseded pre-removal IDs from overwriting fresher acknowledged balances.
 */
type TargetHistory<T extends { id: string; revision: number }> = {
  highestRevisionById: Record<string, number>;
  removedIds: Record<string, true>;
  current: T | null;
  pendingLocal: boolean;
  /** Authoritative snapshotVersion returned by the local mutation, when available. */
  pendingLocalVersion?: number;
};

function createTargetHistory<T extends { id: string; revision: number }>(
  initial: T | null,
): TargetHistory<T> {
  return {
    highestRevisionById: initial ? { [initial.id]: initial.revision } : {},
    removedIds: {},
    current: initial,
    pendingLocal: false,
  };
}

function recordLocalSave<T extends { id: string; revision: number }>(
  history: TargetHistory<T>,
  saved: T,
  snapshotVersion?: number,
): TargetHistory<T> {
  const previousId = history.current?.id;
  const removedIds =
    previousId && previousId !== saved.id
      ? { ...history.removedIds, [previousId]: true as const }
      : history.removedIds;
  return {
    highestRevisionById: {
      ...history.highestRevisionById,
      [saved.id]: Math.max(history.highestRevisionById[saved.id] ?? 0, saved.revision),
    },
    removedIds,
    current: saved,
    pendingLocal: true,
    pendingLocalVersion: snapshotVersion,
  };
}

function recordLocalRemove<T extends { id: string; revision: number }>(
  history: TargetHistory<T>,
  removedId: string,
  snapshotVersion?: number,
): TargetHistory<T> {
  return {
    highestRevisionById: history.highestRevisionById,
    removedIds: { ...history.removedIds, [removedId]: true },
    current: null,
    pendingLocal: true,
    pendingLocalVersion: snapshotVersion,
  };
}

function reconcileTargetHistory<T extends { id: string; revision: number }>(
  history: TargetHistory<T>,
  incoming: T | null,
  incomingSnapshotVersion?: number,
): { effective: T | null; nextHistory: TargetHistory<T>; changed: boolean } {
  if (incoming !== null) {
    if (history.removedIds[incoming.id]) {
      return { effective: history.current, nextHistory: history, changed: false };
    }
    const highest = history.highestRevisionById[incoming.id] ?? 0;
    if (incoming.revision < highest) {
      return { effective: history.current, nextHistory: history, changed: false };
    }
    const sameIdentity =
      history.current !== null &&
      history.current.id === incoming.id &&
      history.current.revision === incoming.revision;
    if (sameIdentity) {
      if (!history.pendingLocal) {
        return { effective: incoming, nextHistory: history, changed: false };
      }
      return {
        effective: incoming,
        nextHistory: {
          ...history,
          current: incoming,
          pendingLocal: false,
          pendingLocalVersion: undefined,
        },
        changed: true,
      };
    }
    return {
      effective: incoming,
      nextHistory: {
        highestRevisionById: {
          ...history.highestRevisionById,
          [incoming.id]: Math.max(highest, incoming.revision),
        },
        removedIds: history.removedIds,
        current: incoming,
        pendingLocal: false,
        pendingLocalVersion: undefined,
      },
      changed: true,
    };
  }
  if (history.pendingLocal) {
    // An authoritative snapshot strictly newer than our acknowledged local mutation supersedes
    // pending local state, allowing a real remote deletion to clear a saved balance even if the
    // intermediate catch-up refresh was skipped.
    const supersededByNewerSnapshot =
      incomingSnapshotVersion !== undefined &&
      history.pendingLocalVersion !== undefined &&
      incomingSnapshotVersion > history.pendingLocalVersion;
    if (history.current !== null && !supersededByNewerSnapshot) {
      return { effective: history.current, nextHistory: history, changed: false };
    }
    return {
      effective: null,
      nextHistory: {
        ...history,
        current: null,
        pendingLocal: false,
        pendingLocalVersion: undefined,
      },
      changed: true,
    };
  }
  if (history.current === null) {
    return { effective: null, nextHistory: history, changed: false };
  }
  return {
    effective: null,
    nextHistory: {
      highestRevisionById: history.highestRevisionById,
      removedIds: history.removedIds,
      current: null,
      pendingLocal: false,
      pendingLocalVersion: undefined,
    },
    changed: true,
  };
}

function reconcileDirectorTargets(
  historyByTarget: Record<string, TargetHistory<DirectorLoanBalance>>,
  incomingBalances: DirectorLoanBalance[],
  incomingSnapshotVersion?: number,
): {
  balances: DirectorLoanBalance[];
  nextHistoryByTarget: Record<string, TargetHistory<DirectorLoanBalance>>;
  changed: boolean;
} {
  const incomingByTarget = new Map<string, DirectorLoanBalance>();
  for (const item of incomingBalances) {
    incomingByTarget.set(directorTargetKey(item.partyId, item.currency), item);
  }
  const allKeys = new Set([...Object.keys(historyByTarget), ...incomingByTarget.keys()]);
  const balances: DirectorLoanBalance[] = [];
  const nextHistoryByTarget: Record<string, TargetHistory<DirectorLoanBalance>> = {};
  let changed = false;
  for (const targetKey of allKeys) {
    const existing = historyByTarget[targetKey];
    const current = existing ?? createTargetHistory<DirectorLoanBalance>(null);
    const reconciled = reconcileTargetHistory(
      current,
      incomingByTarget.get(targetKey) ?? null,
      incomingSnapshotVersion,
    );
    if (reconciled.effective) balances.push(reconciled.effective);
    if (reconciled.changed || !existing) {
      changed = true;
      nextHistoryByTarget[targetKey] = reconciled.nextHistory;
    } else {
      nextHistoryByTarget[targetKey] = existing;
    }
  }
  return { balances, nextHistoryByTarget, changed };
}

function snapshotIdentity(snapshot: OpeningSnapshot): string {
  return `${snapshot.id ?? ""}:${snapshot.revision ?? ""}`;
}

function directorTargetKey(partyId: string | undefined, currency: Currency): string {
  return `${partyId ?? ""}:${currency}`;
}

function WalletOpeningRow({
  companyId,
  wallet,
  duplicateName = false,
  saved,
  snapshotVersion,
  lockDate,
  canEdit,
  onChanged,
  onSnapshotVersion,
}: {
  companyId: string;
  wallet: SuggestedWalletOpening;
  duplicateName?: boolean;
  saved?: Extract<OpeningBalance, { accountKind: "wallet" }>;
  snapshotVersion?: number;
  lockDate: string | null;
  canEdit: boolean;
  onChanged: (message: string) => void;
  onSnapshotVersion: (version: number) => void;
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
  const [history, setHistory] = useState<TargetHistory<WalletBalance>>(() =>
    createTargetHistory(saved ?? null),
  );
  const effectiveSaved = reconcileTargetHistory(history, saved ?? null, snapshotVersion).effective;
  const latestSnapshot = walletSnapshotFromSaved(wallet, effectiveSaved ?? undefined);
  const latestKey = snapshotIdentity(latestSnapshot);
  const baseKey = snapshotIdentity(baseSnapshot);
  const [seenServerKey, setSeenServerKey] = useState(latestKey);
  // Treat server state as changed only when incoming props advance past the last server snapshot
  // we have already seen AND differ from our current local base snapshot. That prevents unrefreshed
  // or out-of-order delayed refreshes from overwriting a just-saved or just-removed local state.
  const serverChanged = latestKey !== seenServerKey && latestKey !== baseKey;
  const isDirty = date !== baseSnapshot.asOfDate || amount !== baseSnapshot.amount;
  const draftStale = serverChanged && isDirty;
  const locked = Boolean(
    (baseSnapshot.id !== null && isDateLocked(baseSnapshot.asOfDate, lockDate)) ||
      (latestSnapshot.id !== null && isDateLocked(latestSnapshot.asOfDate, lockDate)),
  );
  const dateLocked = Boolean(lockDate && date && isDateLocked(date, lockDate));
  const readOnly = !canEdit || locked;

  const latestId = latestSnapshot.id;
  const latestRevision = latestSnapshot.revision;
  const latestAsOfDate = latestSnapshot.asOfDate;
  const latestAmount = latestSnapshot.amount;

  useEffect(() => {
    setHistory((current) => {
      const next = reconcileTargetHistory(current, saved ?? null, snapshotVersion);
      return next.changed ? next.nextHistory : current;
    });
  }, [saved, snapshotVersion]);

  useEffect(() => {
    if (latestKey === seenServerKey) return;
    if (latestKey === baseKey) {
      setSeenServerKey(latestKey);
      return;
    }
    if (isDirty) return;
    setSeenServerKey(latestKey);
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
  }, [
    latestKey,
    seenServerKey,
    baseKey,
    isDirty,
    latestId,
    latestRevision,
    latestAsOfDate,
    latestAmount,
  ]);

  function adoptLatest() {
    setSeenServerKey(latestKey);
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
    if (pending || readOnly || dateLocked || draftStale) return;
    setPending(true);
    setError("");
    const draftKey = JSON.stringify([baseSnapshot.id, baseSnapshot.revision, date, amount.trim()]);
    try {
      const result = await saveOpeningBalanceAction(companyId, {
        accountKind: "wallet",
        ...(wallet.walletId ? { walletId: wallet.walletId } : {}),
        provider: wallet.provider,
        account: wallet.account,
        currency: wallet.currency,
        amount,
        asOfDate: date,
        expectedId: baseSnapshot.id,
        expectedRevision: baseSnapshot.revision,
        operationId: operationIdFor(draftKey),
      });
      if ("error" in result) setError(result.error);
      else {
        const savedBalance = result.data as WalletBalance;
        const next: OpeningSnapshot = {
          id: savedBalance.id,
          revision: savedBalance.revision,
          asOfDate: savedBalance.asOfDate,
          amount: moneyDecimal(deserializeMoney(savedBalance.amount)),
        };
        setHistory((current) =>
          recordLocalSave(current, savedBalance, savedBalance.snapshotVersion),
        );
        if (savedBalance.snapshotVersion !== undefined) {
          onSnapshotVersion(savedBalance.snapshotVersion);
        }
        setSeenServerKey(snapshotIdentity(next));
        setBaseSnapshot(next);
        setDate(next.asOfDate);
        setAmount(next.amount);
        operationRef.current = null;
        onChanged(t("company.openingSaved"));
        router.refresh();
      }
    } catch {
      setError(t("company.openingSaveUncertain"));
    } finally {
      setPending(false);
    }
  }

  async function remove() {
    if (!baseSnapshot.id || baseSnapshot.revision === null || pending || readOnly || draftStale)
      return;
    const removedId = baseSnapshot.id;
    const removedRevision = baseSnapshot.revision;
    setPending(true);
    setError("");
    try {
      const result = await deleteOpeningBalanceAction(companyId, removedId, removedRevision);
      if ("error" in result) setError(result.error);
      else {
        const cleared: OpeningSnapshot = {
          id: null,
          revision: null,
          asOfDate: previousDay(wallet.earliestDate),
          amount: "",
        };
        setHistory((current) => recordLocalRemove(current, removedId, result.snapshotVersion));
        if (result.snapshotVersion !== undefined) {
          onSnapshotVersion(result.snapshotVersion);
        }
        setSeenServerKey(snapshotIdentity(cleared));
        setBaseSnapshot(cleared);
        setDate(cleared.asOfDate);
        setAmount("");
        operationRef.current = null;
        onChanged(t("company.openingRemoved"));
        router.refresh();
      }
    } catch {
      setError(t("company.openingSaveUncertain"));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="grid gap-3 rounded-md border border-border p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-body font-medium text-foreground">
            {wallet.account} · {wallet.currency}
          </p>
          {(() => {
            const subtitle = formatOpeningWalletSubtitle(wallet, duplicateName);
            return subtitle ? (
              <p className="text-caption text-muted-foreground">{subtitle}</p>
            ) : null;
          })()}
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
              disabled={locked || dateLocked || draftStale || !amount.trim() || !date}
              onClick={() => void save()}
            >
              {t("company.saveOpeningBalance")}
            </Button>
            {baseSnapshot.id && (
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
      {canEdit && !locked && dateLocked && lockDate && (
        <p className="text-caption text-muted-foreground">
          {t("company.lockDateOpeningBalanceHint", { date: formatDate(lockDate) })}
        </p>
      )}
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
  const [dlPartyId, setDlPartyId] = useState(defaultParty?.id ?? "");
  const selectedParty = directorParties.find((party) => party.id === dlPartyId) ?? null;
  const selectedPartyInvalid = Boolean(dlPartyId) && !selectedParty;
  const showPartyPicker =
    directorParties.length > 1 || (directorParties.length > 0 && !selectedParty);
  const missingParty = (partiesLoaded || directorParties.length > 0) && !selectedParty;
  const [notice, setNotice] = useState("");
  const [acceptedData, setAcceptedData] = useState<OpeningBalancesData>(data);
  const [minSnapshotVersion, setMinSnapshotVersion] = useState<number>(data.snapshotVersion ?? -1);
  const incomingVersion = data.snapshotVersion;
  // Discard out-of-order server snapshots older than the highest authoritative company
  // opening_balance_version we have already observed or received from a local save/delete.
  const effectiveData =
    incomingVersion !== undefined && incomingVersion < minSnapshotVersion ? acceptedData : data;

  useEffect(() => {
    if (incomingVersion === undefined) {
      setAcceptedData(data);
      return;
    }
    if (incomingVersion >= minSnapshotVersion) {
      setAcceptedData(data);
      if (incomingVersion > minSnapshotVersion) {
        setMinSnapshotVersion(incomingVersion);
      }
    }
  }, [data, incomingVersion, minSnapshotVersion]);

  const recordSnapshotVersion = (version: number) => {
    setMinSnapshotVersion((current) => Math.max(current, version));
  };

  const defaultDlDate = effectiveData.wallets[0]
    ? previousDay(effectiveData.wallets[0].earliestDate)
    : new Date().toISOString().slice(0, 10);
  const [dlCurrency, setDlCurrency] = useState<Currency>(company.reportingCurrency ?? "GBP");
  const [dlPending, setDlPending] = useState(false);
  const [dlError, setDlError] = useState("");
  const dlOperationRef = useRef<{ key: string; id: string } | null>(null);

  const [directorHistoryByTarget, setDirectorHistoryByTarget] = useState<
    Record<string, TargetHistory<DirectorLoanBalance>>
  >(() => {
    const initial: Record<string, TargetHistory<DirectorLoanBalance>> = {};
    for (const item of effectiveData.balances) {
      if (item.accountKind !== "director-loan") continue;
      initial[directorTargetKey(item.partyId, item.currency)] = createTargetHistory(item);
    }
    return initial;
  });

  const walletBalances = effectiveData.balances.filter(
    (item): item is WalletBalance => item.accountKind === "wallet",
  );
  const rawDirectorBalances = effectiveData.balances.filter(
    (item): item is DirectorLoanBalance => item.accountKind === "director-loan",
  );
  // Reconcile incoming director-loan balances against monotonic per-target revision and removal
  // history so delayed older refreshes, recreations before refresh, and target switches never
  // restore obsolete balances.
  const directorBalances = reconcileDirectorTargets(
    directorHistoryByTarget,
    rawDirectorBalances,
    effectiveData.snapshotVersion,
  ).balances;

  useEffect(() => {
    setDirectorHistoryByTarget((current) => {
      const incoming = effectiveData.balances.filter(
        (item): item is DirectorLoanBalance => item.accountKind === "director-loan",
      );
      const result = reconcileDirectorTargets(current, incoming, effectiveData.snapshotVersion);
      return result.changed ? result.nextHistoryByTarget : current;
    });
  }, [effectiveData.balances, effectiveData.snapshotVersion]);

  function directorSnapshotFor(partyId: string, currency: Currency): OpeningSnapshot {
    const existing = directorBalances.find(
      (item) => item.currency === currency && (partyId ? item.partyId === partyId : true),
    );
    return {
      id: existing?.id ?? null,
      revision: existing?.revision ?? null,
      asOfDate: existing?.asOfDate ?? defaultDlDate,
      amount: existing ? moneyDecimal(deserializeMoney(existing.amount)) : "",
    };
  }

  const currentPartyKey = selectedParty?.id ?? "";
  const latestDlSnapshot = directorSnapshotFor(currentPartyKey, dlCurrency);
  const [dlBaseSnapshot, setDlBaseSnapshot] = useState<OpeningSnapshot>(() => latestDlSnapshot);
  const [dlDate, setDlDate] = useState(dlBaseSnapshot.asOfDate);
  const [dlAmount, setDlAmount] = useState(dlBaseSnapshot.amount);

  const latestDlKey = `${currentPartyKey}:${dlCurrency}:${snapshotIdentity(latestDlSnapshot)}`;
  const baseDlKey = `${currentPartyKey}:${dlCurrency}:${snapshotIdentity(dlBaseSnapshot)}`;
  const [dlSeenServerKey, setDlSeenServerKey] = useState(latestDlKey);
  const dlServerChanged = latestDlKey !== dlSeenServerKey && latestDlKey !== baseDlKey;
  const dlIsDirty = dlDate !== dlBaseSnapshot.asOfDate || dlAmount !== dlBaseSnapshot.amount;
  const dlDraftStale = dlServerChanged && dlIsDirty;

  const latestDlId = latestDlSnapshot.id;
  const latestDlRevision = latestDlSnapshot.revision;
  const latestDlAsOfDate = latestDlSnapshot.asOfDate;
  const latestDlAmount = latestDlSnapshot.amount;

  useEffect(() => {
    if (latestDlKey === dlSeenServerKey) return;
    if (latestDlKey === baseDlKey) {
      setDlSeenServerKey(latestDlKey);
      return;
    }
    if (dlIsDirty) return;
    setDlSeenServerKey(latestDlKey);
    setDlBaseSnapshot({
      id: latestDlId,
      revision: latestDlRevision,
      asOfDate: latestDlAsOfDate,
      amount: latestDlAmount,
    });
    setDlDate(latestDlAsOfDate);
    setDlAmount(latestDlAmount);
    setDlError("");
    dlOperationRef.current = null;
  }, [
    latestDlKey,
    dlSeenServerKey,
    baseDlKey,
    dlIsDirty,
    latestDlId,
    latestDlRevision,
    latestDlAsOfDate,
    latestDlAmount,
  ]);

  function switchDirectorTarget(nextPartyId: string, nextCurrency: Currency) {
    const resolvedParty = directorParties.find((party) => party.id === nextPartyId) ?? null;
    const nextPartyKey = resolvedParty?.id ?? "";
    const nextSnapshot = directorSnapshotFor(nextPartyKey, nextCurrency);
    setDlPartyId(nextPartyId);
    setDlCurrency(nextCurrency);
    setDlSeenServerKey(`${nextPartyKey}:${nextCurrency}:${snapshotIdentity(nextSnapshot)}`);
    setDlBaseSnapshot(nextSnapshot);
    setDlDate(nextSnapshot.asOfDate);
    setDlAmount(nextSnapshot.amount);
    setDlError("");
    dlOperationRef.current = null;
  }

  function adoptLatestDirectorTarget() {
    setDlSeenServerKey(latestDlKey);
    setDlBaseSnapshot(latestDlSnapshot);
    setDlDate(latestDlSnapshot.asOfDate);
    setDlAmount(latestDlSnapshot.amount);
    setDlError("");
    dlOperationRef.current = null;
  }

  function dlOperationIdFor(draftKey: string): string {
    if (dlOperationRef.current?.key === draftKey) return dlOperationRef.current.id;
    const next = { key: draftKey, id: crypto.randomUUID() };
    dlOperationRef.current = next;
    return next.id;
  }

  const dlLocked = Boolean(
    lockDate &&
      (isDateLocked(dlDate, lockDate) ||
        (dlBaseSnapshot.id !== null && isDateLocked(dlBaseSnapshot.asOfDate, lockDate))),
  );

  async function saveDirectorLoan() {
    if (dlPending || missingParty || !canEditDirectorLoan || dlDraftStale || dlLocked) return;
    setDlPending(true);
    setDlError("");
    const draftKey = JSON.stringify([
      selectedParty?.id ?? null,
      dlCurrency,
      dlBaseSnapshot.id,
      dlBaseSnapshot.revision,
      dlDate,
      dlAmount.trim(),
    ]);
    try {
      const result = await saveOpeningBalanceAction(companyId, {
        accountKind: "director-loan",
        currency: dlCurrency,
        amount: dlAmount,
        asOfDate: dlDate,
        ...(selectedParty ? { partyId: selectedParty.id } : {}),
        expectedId: dlBaseSnapshot.id,
        expectedRevision: dlBaseSnapshot.revision,
        operationId: dlOperationIdFor(draftKey),
      });
      if ("error" in result) setDlError(result.error);
      else {
        const savedBalance = result.data as DirectorLoanBalance;
        const nextSnapshot: OpeningSnapshot = {
          id: savedBalance.id,
          revision: savedBalance.revision,
          asOfDate: savedBalance.asOfDate,
          amount: moneyDecimal(deserializeMoney(savedBalance.amount)),
        };
        const targetKey = directorTargetKey(savedBalance.partyId ?? currentPartyKey, dlCurrency);
        setDirectorHistoryByTarget((current) => ({
          ...current,
          [targetKey]: recordLocalSave(
            current[targetKey] ?? createTargetHistory<DirectorLoanBalance>(null),
            savedBalance,
            savedBalance.snapshotVersion,
          ),
        }));
        if (savedBalance.snapshotVersion !== undefined) {
          recordSnapshotVersion(savedBalance.snapshotVersion);
        }
        setDlSeenServerKey(`${currentPartyKey}:${dlCurrency}:${snapshotIdentity(nextSnapshot)}`);
        setDlBaseSnapshot(nextSnapshot);
        setDlDate(nextSnapshot.asOfDate);
        setDlAmount(nextSnapshot.amount);
        dlOperationRef.current = null;
        setNotice(t("company.openingSaved"));
        router.refresh();
      }
    } catch {
      setDlError(t("company.openingSaveUncertain"));
    } finally {
      setDlPending(false);
    }
  }

  async function removeDirectorLoan(item: DirectorLoanBalance) {
    if (dlPending || !canEditDirectorLoan) return;
    setDlPending(true);
    setDlError("");
    try {
      const result = await deleteOpeningBalanceAction(companyId, item.id, item.revision);
      if ("error" in result) setDlError(result.error);
      else {
        const targetKey = directorTargetKey(item.partyId, item.currency);
        setDirectorHistoryByTarget((current) => ({
          ...current,
          [targetKey]: recordLocalRemove(
            current[targetKey] ?? createTargetHistory<DirectorLoanBalance>(item),
            item.id,
            result.snapshotVersion,
          ),
        }));
        if (result.snapshotVersion !== undefined) {
          recordSnapshotVersion(result.snapshotVersion);
        }
        if (dlBaseSnapshot.id === item.id) {
          const cleared: OpeningSnapshot = {
            id: null,
            revision: null,
            asOfDate: defaultDlDate,
            amount: "",
          };
          setDlSeenServerKey(`${currentPartyKey}:${dlCurrency}:${snapshotIdentity(cleared)}`);
          setDlBaseSnapshot(cleared);
          setDlDate(cleared.asOfDate);
          setDlAmount("");
          dlOperationRef.current = null;
        }
        setNotice(t("company.openingRemoved"));
        router.refresh();
      }
    } catch {
      setDlError(t("company.openingSaveUncertain"));
    } finally {
      setDlPending(false);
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
          {effectiveData.wallets.length > 0 ? (
            (() => {
              const nameCurrencyCounts = new Map<string, number>();
              for (const w of effectiveData.wallets) {
                const k = `${w.account}\0${w.currency}`;
                nameCurrencyCounts.set(k, (nameCurrencyCounts.get(k) ?? 0) + 1);
              }
              return effectiveData.wallets.map((wallet) => {
                const saved = walletBalances.find((item) =>
                  wallet.walletId && item.walletId
                    ? item.walletId === wallet.walletId
                    : !wallet.walletId &&
                      !item.walletId &&
                      item.provider === wallet.provider &&
                      item.account === wallet.account &&
                      item.currency === wallet.currency,
                );
                const duplicateName =
                  (nameCurrencyCounts.get(`${wallet.account}\0${wallet.currency}`) ?? 0) > 1;
                return (
                  <WalletOpeningRow
                    key={
                      wallet.walletId ?? `${wallet.provider}:${wallet.account}:${wallet.currency}`
                    }
                    companyId={companyId}
                    wallet={wallet}
                    duplicateName={duplicateName}
                    saved={saved}
                    snapshotVersion={effectiveData.snapshotVersion}
                    lockDate={lockDate}
                    canEdit={canManageOpeningBalances}
                    onChanged={setNotice}
                    onSnapshotVersion={recordSnapshotVersion}
                  />
                );
              });
            })()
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
                            onClick={() => void removeDirectorLoan(item)}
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
            {canEditDirectorLoan && !noEligibleParties && selectedPartyInvalid && (
              <Feedback tone="warning" title={t("company.selectedDirectorNoLongerActive")} />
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
                      onChange={(event) =>
                        switchDirectorTarget(event.currentTarget.value, dlCurrency)
                      }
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
                    onChange={(event) =>
                      switchDirectorTarget(dlPartyId, event.currentTarget.value as Currency)
                    }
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
                  disabled={!dlAmount.trim() || !dlDate || missingParty || dlDraftStale || dlLocked}
                  onClick={() => void saveDirectorLoan()}
                >
                  {t("company.saveOpeningBalance")}
                </Button>
              </div>
            )}
            {canEditDirectorLoan && dlLocked && lockDate && (
              <p className="text-caption text-muted-foreground">
                {t("company.lockDateOpeningBalanceHint", { date: formatDate(lockDate) })}
              </p>
            )}
            {dlError && <Feedback tone="danger" title={dlError} />}
          </div>
        )}
      </CardBody>
    </Card>
  );
}
