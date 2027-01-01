"use client";

import { useRouter } from "next/navigation";
import { useId, useState } from "react";
import {
  linkWalletSourceAction,
  renameWalletAction,
} from "@/app/app/companies/[companyId]/bank-accounts/wallet-actions";
import { Button, Feedback, NativeSelect, TextField } from "@/components/ui";
import { t } from "@/i18n";
import { formatDate } from "@/lib/format";
import { statementProviderLabel } from "@/lib/provider-label";
import type { ImportedWallet } from "@/lib/statement-import";

export function formatLinkableWalletOptionLabel(
  candidate: ImportedWallet,
  duplicateName: boolean,
): string {
  const src = candidate.sources?.[0];
  const providerLabel = statementProviderLabel(src?.provider ?? candidate.provider);
  const parts: string[] = [providerLabel];
  if (src?.account && (duplicateName || src.account !== candidate.account)) {
    parts.push(src.account);
  }
  parts.push(candidate.currency);
  if (candidate.earliestDate && candidate.latestDate) {
    parts.push(
      candidate.earliestDate === candidate.latestDate
        ? formatDate(candidate.earliestDate)
        : `${formatDate(candidate.earliestDate)} to ${formatDate(candidate.latestDate)}`,
    );
  } else if (candidate.rowCount === 0) {
    parts.push("no transactions");
  }
  return `${candidate.account} (${parts.join(" · ")})`;
}

export function WalletManagementControls({
  companyId,
  selected,
  wallets,
  canManageSettings,
}: {
  companyId: string;
  selected: ImportedWallet;
  wallets: ImportedWallet[];
  canManageSettings: boolean;
}) {
  const router = useRouter();
  const idPrefix = useId();
  const [name, setName] = useState(selected.account);
  const [selectedSourceWalletId, setSelectedSourceWalletId] = useState("");
  const [pending, setPending] = useState<"rename" | "link" | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const linkableWallets = wallets.filter(
    (candidate) =>
      candidate.walletId &&
      candidate.walletId !== selected.walletId &&
      candidate.currency === selected.currency &&
      candidate.sources?.length === 1,
  );

  const linkableNameCounts = new Map<string, number>();
  for (const candidate of linkableWallets) {
    linkableNameCounts.set(candidate.account, (linkableNameCounts.get(candidate.account) ?? 0) + 1);
  }

  const showSources = Boolean(selected.sources && selected.sources.length > 1);
  if (!showSources && (!canManageSettings || !selected.walletId)) return null;

  async function handleRename() {
    if (!selected.walletId || !canManageSettings || pending) return;
    const trimmed = name.trim();
    if (!trimmed || trimmed === selected.account) return;
    setPending("rename");
    setError("");
    setNotice("");
    try {
      const result = await renameWalletAction(companyId, selected.walletId, trimmed);
      if ("error" in result) setError(result.error);
      else {
        setNotice(t("banking.walletRenamed"));
        router.refresh();
      }
    } catch {
      setError(t("banking.feedActionFailed"));
    } finally {
      setPending(null);
    }
  }

  async function handleLink() {
    if (!selected.walletId || !canManageSettings || pending || !selectedSourceWalletId) return;
    const candidate = linkableWallets.find((w) => w.walletId === selectedSourceWalletId);
    const source = candidate?.sources?.[0];
    if (!candidate?.walletId || !source) return;
    setPending("link");
    setError("");
    setNotice("");
    try {
      const result = await linkWalletSourceAction(companyId, {
        targetWalletId: selected.walletId,
        provider: source.provider,
        accountName: source.account,
        currency: candidate.currency,
        expectedSourceWalletId: candidate.walletId,
      });
      if ("error" in result) setError(result.error);
      else {
        setSelectedSourceWalletId("");
        setNotice(t("banking.linkSourceSuccess", { wallet: selected.account }));
        router.refresh();
      }
    } catch {
      setError(t("banking.feedActionFailed"));
    } finally {
      setPending(null);
    }
  }

  return (
    <div className="grid gap-4 border-t border-border pt-4">
      {showSources && selected.sources ? (
        <div className="grid gap-1.5">
          <p className="text-caption font-medium text-muted-foreground">
            {t("banking.walletSources")}
          </p>
          <ul className="flex flex-wrap gap-2 text-caption text-muted-foreground">
            {selected.sources.map((source) => (
              <li
                key={`${source.provider}:${source.account}`}
                className="rounded-md border border-border bg-subtle/50 px-2.5 py-1"
              >
                {statementProviderLabel(source.provider)} · {source.account}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {notice ? <Feedback tone="success" title={notice} /> : null}
      {error ? <Feedback tone="danger" title={error} /> : null}
      {canManageSettings && selected.walletId ? (
        <div className="grid gap-4 md:grid-cols-2">
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-[200px] flex-1">
              <TextField
                id={`${idPrefix}-rename`}
                label={t("banking.walletRename")}
                maxLength={120}
                value={name}
                disabled={Boolean(pending)}
                onChange={(event) => {
                  setName(event.currentTarget.value);
                  setError("");
                }}
              />
            </div>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={!name.trim() || name.trim() === selected.account || Boolean(pending)}
              loading={pending === "rename"}
              onClick={() => void handleRename()}
            >
              {t("banking.walletNameSave")}
            </Button>
          </div>
          {linkableWallets.length > 0 ? (
            <div className="grid gap-2">
              <div className="flex flex-wrap items-end gap-2">
                <div className="grid min-w-[200px] flex-1 gap-1.5">
                  <label htmlFor={`${idPrefix}-link`} className="text-body font-medium">
                    {t("banking.linkSourceTitle")}
                  </label>
                  <NativeSelect
                    id={`${idPrefix}-link`}
                    aria-label={t("banking.linkSourceSelect", { wallet: selected.account })}
                    value={selectedSourceWalletId}
                    disabled={Boolean(pending)}
                    onChange={(event) => {
                      setSelectedSourceWalletId(event.currentTarget.value);
                      setError("");
                    }}
                  >
                    <option value="">{t("banking.linkSourceChoose")}</option>
                    {linkableWallets.map((candidate) => (
                      <option key={candidate.walletId} value={candidate.walletId}>
                        {formatLinkableWalletOptionLabel(
                          candidate,
                          (linkableNameCounts.get(candidate.account) ?? 0) > 1,
                        )}
                      </option>
                    ))}
                  </NativeSelect>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={!selectedSourceWalletId || Boolean(pending)}
                  loading={pending === "link"}
                  onClick={() => void handleLink()}
                >
                  {t("banking.linkSourceSubmit")}
                </Button>
              </div>
              <p className="text-caption text-muted-foreground">{t("banking.linkSourceHelp")}</p>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
