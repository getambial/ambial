"use client";

import { deserializeMoney } from "@ambial/core/money";
import { ChevronDown, KeyRound, Link2, RefreshCw, Unlink } from "lucide-react";
import { useRouter } from "next/navigation";
import { type FormEvent, useId, useState } from "react";
import {
  connectTokenFeedAction,
  disconnectBankConnectionAction,
  reconnectTokenFeedAction,
  syncBankConnectionAction,
  toggleBankAccountSyncAction,
} from "@/app/app/companies/[companyId]/bank-accounts/sync-actions";
import { MoneyAmount } from "@/components/money/money-amount";
import {
  Badge,
  type BadgeTone,
  Button,
  Card,
  CardBody,
  CardHeader,
  CardTitle,
  Dialog,
  Feedback,
  NativeSelect,
  TextField,
} from "@/components/ui";
import { t } from "@/i18n";
import type {
  BankConnectionStatus,
  BankConnectionView,
  BankConnectorDescriptor,
  BankConnectorId,
  BankSyncRunStatus,
} from "@/lib/bank-sync";
import { formatDate } from "@/lib/format";

function statusMeta(status: BankConnectionStatus): { label: string; tone: BadgeTone } {
  switch (status) {
    case "active":
      return { label: t("banking.feedStatusActive"), tone: "success" };
    case "needs-reauth":
      return { label: t("banking.feedStatusNeedsReauth"), tone: "warning" };
    case "error":
      return { label: t("banking.feedStatusError"), tone: "danger" };
    case "disconnected":
      return { label: t("banking.feedStatusDisconnected"), tone: "neutral" };
  }
}

function runStatusMeta(status: BankSyncRunStatus): { label: string; tone: BadgeTone } {
  switch (status) {
    case "succeeded":
      return { label: t("banking.feedRunStatusSucceeded"), tone: "success" };
    case "partial":
      return { label: t("banking.feedRunStatusPartial"), tone: "warning" };
    case "failed":
      return { label: t("banking.feedRunStatusFailed"), tone: "danger" };
  }
}

function formatUtcTimestamp(iso: string): string {
  const datePart = formatDate(iso.slice(0, 10));
  const timePart = iso.slice(11, 16);
  return timePart ? `${datePart} ${timePart} UTC` : datePart;
}

export function ConnectedFeeds({
  companyId,
  connections,
  connectors,
}: {
  companyId: string;
  connections: BankConnectionView[];
  connectors: BankConnectorDescriptor[];
}) {
  const router = useRouter();
  const id = useId();
  const availableTokenConnectors = connectors.filter((c) => c.available && c.authKind === "token");
  const [connectOpen, setConnectOpen] = useState(false);
  const [selectedConnectorId, setSelectedConnectorId] = useState<BankConnectorId>(
    availableTokenConnectors[0]?.id ?? "starling",
  );
  const [token, setToken] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [initialSyncDays, setInitialSyncDays] = useState("90");
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState("");

  const [reconnectTarget, setReconnectTarget] = useState<BankConnectionView | null>(null);
  const [reconnectToken, setReconnectToken] = useState("");
  const [reconnecting, setReconnecting] = useState(false);
  const [reconnectError, setReconnectError] = useState("");

  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [togglingAccountId, setTogglingAccountId] = useState<string | null>(null);
  const [disconnectTarget, setDisconnectTarget] = useState<BankConnectionView | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const [disconnectError, setDisconnectError] = useState("");
  const [notice, setNotice] = useState<{
    tone: "success" | "warning" | "danger";
    text: string;
  } | null>(null);

  const selectedConnector = connectors.find((c) => c.id === selectedConnectorId);

  function closeConnectDialog() {
    if (connecting) return;
    setConnectOpen(false);
    setToken("");
    setDisplayName("");
    setConnectError("");
  }

  function closeReconnectDialog() {
    if (reconnecting) return;
    setReconnectTarget(null);
    setReconnectToken("");
    setReconnectError("");
  }

  function closeDisconnectDialog() {
    if (disconnecting) return;
    setDisconnectTarget(null);
    setDisconnectError("");
  }

  async function submitConnect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (connecting) return;
    setConnecting(true);
    setConnectError("");
    const result = await connectTokenFeedAction(companyId, {
      connectorId: selectedConnectorId,
      token,
      displayName: displayName.trim() || undefined,
      initialSyncDays: Number(initialSyncDays) || 90,
    });
    setConnecting(false);
    if ("error" in result) {
      setConnectError(result.error);
      return;
    }
    const { initialSync } = result.data;
    setToken("");
    setDisplayName("");
    setConnectOpen(false);
    if (initialSync.status === "failed") {
      setNotice({
        tone: "danger",
        text: initialSync.errorMessage ?? t("banking.feedActionFailed"),
      });
    } else if (initialSync.status === "partial" && initialSync.errorMessage) {
      setNotice({
        tone: "warning",
        text: `${t("banking.connectFeedSuccess", {
          imported: initialSync.importedCount,
          duplicates: initialSync.duplicateCount,
        })} ${initialSync.errorMessage}`,
      });
    } else {
      setNotice({
        tone: "success",
        text: t("banking.connectFeedSuccess", {
          imported: initialSync.importedCount,
          duplicates: initialSync.duplicateCount,
        }),
      });
    }
    router.refresh();
  }

  async function submitReconnect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!reconnectTarget || reconnecting) return;
    setReconnecting(true);
    setReconnectError("");
    const result = await reconnectTokenFeedAction(companyId, reconnectTarget.id, reconnectToken);
    setReconnecting(false);
    if ("error" in result) {
      setReconnectError(result.error);
      return;
    }
    const { sync } = result.data;
    setReconnectToken("");
    setReconnectTarget(null);
    if (sync.status === "failed") {
      setNotice({ tone: "danger", text: sync.errorMessage ?? t("banking.feedActionFailed") });
    } else if (sync.status === "partial" && sync.errorMessage) {
      setNotice({ tone: "warning", text: sync.errorMessage });
    } else {
      setNotice({
        tone: "success",
        text: t("banking.feedRunSummary", {
          imported: sync.importedCount,
          duplicates: sync.duplicateCount,
        }),
      });
    }
    router.refresh();
  }

  async function handleSync(connectionId: string) {
    if (syncingId) return;
    setSyncingId(connectionId);
    setNotice(null);
    const result = await syncBankConnectionAction(companyId, connectionId);
    setSyncingId(null);
    if ("error" in result) {
      setNotice({ tone: "danger", text: result.error });
      return;
    }
    const run = result.data;
    if (run.status === "failed") {
      setNotice({ tone: "danger", text: run.errorMessage ?? t("banking.feedActionFailed") });
    } else if (run.status === "partial" && run.errorMessage) {
      setNotice({ tone: "warning", text: run.errorMessage });
    } else {
      setNotice({
        tone: "success",
        text: t("banking.feedRunSummary", {
          imported: run.importedCount,
          duplicates: run.duplicateCount,
        }),
      });
    }
    router.refresh();
  }

  async function handleToggleAccount(connectionId: string, accountId: string, enabled: boolean) {
    if (togglingAccountId) return;
    setTogglingAccountId(accountId);
    setNotice(null);
    const result = await toggleBankAccountSyncAction(companyId, connectionId, accountId, enabled);
    setTogglingAccountId(null);
    if ("error" in result) {
      setNotice({ tone: "danger", text: result.error });
    } else {
      router.refresh();
    }
  }

  async function handleDisconnect() {
    if (!disconnectTarget || disconnecting) return;
    setDisconnecting(true);
    setDisconnectError("");
    const result = await disconnectBankConnectionAction(companyId, disconnectTarget.id);
    setDisconnecting(false);
    if ("error" in result) {
      setDisconnectError(result.error);
    } else {
      setDisconnectTarget(null);
      router.refresh();
    }
  }

  return (
    <section className="mb-6 grid gap-4" aria-label={t("banking.connectedFeeds")}>
      <Card>
        <CardHeader className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <CardTitle>{t("banking.connectedFeeds")}</CardTitle>
            <p className="mt-1 text-caption text-muted-foreground">
              {t("banking.connectedFeedsHelp")}
            </p>
          </div>
          <Button
            size="sm"
            variant="secondary"
            leadingIcon={<Link2 />}
            disabled={availableTokenConnectors.length === 0}
            onClick={() => {
              setConnectError("");
              setConnectOpen(true);
            }}
          >
            {t("banking.connectFeed")}
          </Button>
        </CardHeader>
        <CardBody className="grid gap-4">
          {notice ? <Feedback tone={notice.tone} title={notice.text} /> : null}
          {connections.length === 0 ? (
            <p className="text-body text-muted-foreground">{t("banking.feedNoConnections")}</p>
          ) : (
            <div className="grid gap-4">
              {connections.map((conn) => {
                const badge = statusMeta(conn.status);
                const isSyncing = syncingId === conn.id;
                return (
                  <div
                    key={conn.id}
                    className="grid gap-3 rounded-lg border border-border bg-subtle/30 p-4"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="grid gap-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-body font-medium text-foreground">
                            {conn.displayName}
                          </span>
                          <Badge tone={badge.tone}>{badge.label}</Badge>
                        </div>
                        <p className="text-caption text-muted-foreground">
                          {conn.lastSyncedAt
                            ? t("banking.feedLastSynced", {
                                date: formatUtcTimestamp(conn.lastSyncedAt),
                              })
                            : t("banking.feedNeverSynced")}{" "}
                          · {t("banking.feedAutoSyncEvery", { minutes: conn.syncIntervalMinutes })}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {conn.authKind === "token" &&
                        (conn.status === "needs-reauth" || conn.status === "error") ? (
                          <Button
                            size="xs"
                            variant="primary"
                            leadingIcon={<KeyRound />}
                            disabled={Boolean(syncingId)}
                            onClick={() => {
                              setReconnectError("");
                              setReconnectToken("");
                              setReconnectTarget(conn);
                            }}
                          >
                            {t("banking.reconnectFeed")}
                          </Button>
                        ) : null}
                        <Button
                          size="xs"
                          variant="secondary"
                          leadingIcon={<RefreshCw />}
                          loading={isSyncing}
                          disabled={Boolean(syncingId)}
                          onClick={() => void handleSync(conn.id)}
                        >
                          {isSyncing ? t("banking.syncing") : t("banking.syncNow")}
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          leadingIcon={<Unlink />}
                          disabled={Boolean(syncingId)}
                          onClick={() => {
                            setDisconnectError("");
                            setDisconnectTarget(conn);
                          }}
                        >
                          {t("banking.disconnectFeed")}
                        </Button>
                      </div>
                    </div>

                    {conn.lastError ? (
                      <Feedback
                        tone={conn.status === "active" ? "warning" : "danger"}
                        title={conn.lastError}
                      />
                    ) : null}

                    {conn.accounts.length > 0 ? (
                      <ul className="m-0 grid list-none divide-y divide-border rounded-md border border-border bg-card p-0">
                        {conn.accounts.map((acc) => {
                          const isToggling = togglingAccountId === acc.id;
                          return (
                            <li
                              key={acc.id}
                              className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5 text-caption"
                            >
                              <div className="grid gap-0.5">
                                <span className="font-medium text-foreground">
                                  {acc.accountName} · {acc.currency}
                                </span>
                                {acc.latestBalance ? (
                                  <span className="text-muted-foreground">
                                    <MoneyAmount value={deserializeMoney(acc.latestBalance)} />
                                  </span>
                                ) : null}
                              </div>
                              <Button
                                size="xs"
                                variant="ghost"
                                loading={isToggling}
                                disabled={Boolean(togglingAccountId) || Boolean(syncingId)}
                                aria-pressed={acc.syncEnabled}
                                aria-label={
                                  acc.syncEnabled
                                    ? t("banking.feedAccountPauseAction", {
                                        account: acc.accountName,
                                      })
                                    : t("banking.feedAccountResumeAction", {
                                        account: acc.accountName,
                                      })
                                }
                                onClick={() =>
                                  void handleToggleAccount(conn.id, acc.id, !acc.syncEnabled)
                                }
                              >
                                {acc.syncEnabled
                                  ? t("banking.feedAccountSyncEnabled")
                                  : t("banking.feedAccountSyncPaused")}
                              </Button>
                            </li>
                          );
                        })}
                      </ul>
                    ) : null}

                    {conn.recentRuns.length > 0 ? (
                      <details className="group border-t border-border pt-2.5">
                        <summary className="flex cursor-pointer list-none items-center gap-1.5 text-caption font-medium text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
                          <ChevronDown
                            className="size-3.5 transition-transform group-open:rotate-180"
                            aria-hidden="true"
                          />
                          {t("banking.feedSyncHistory", { count: conn.recentRuns.length })}
                        </summary>
                        <ul className="m-0 mt-2 grid list-none gap-1.5 p-0 text-caption">
                          {conn.recentRuns.map((run) => {
                            const runBadge = runStatusMeta(run.status);
                            return (
                              <li
                                key={run.id}
                                className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/60 bg-card px-2.5 py-1.5"
                              >
                                <span>
                                  {formatUtcTimestamp(run.startedAt)} ·{" "}
                                  {t("banking.feedRunSummary", {
                                    imported: run.importedCount,
                                    duplicates: run.duplicateCount,
                                  })}
                                  {run.skippedLockedCount > 0
                                    ? ` · ${t("banking.feedRunSkippedLocked", { count: run.skippedLockedCount })}`
                                    : ""}
                                </span>
                                <Badge tone={runBadge.tone}>{runBadge.label}</Badge>
                              </li>
                            );
                          })}
                        </ul>
                      </details>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </CardBody>
      </Card>

      {connectOpen ? (
        <Dialog title={t("banking.connectFeedTitle")} onClose={closeConnectDialog}>
          <form onSubmit={submitConnect} className="grid gap-4 p-6">
            <div className="grid gap-1.5">
              <label htmlFor={`${id}-provider`} className="text-body font-medium">
                {t("banking.connectFeedChooseProvider")}
              </label>
              <NativeSelect
                id={`${id}-provider`}
                value={selectedConnectorId}
                disabled={connecting}
                onChange={(event) => {
                  setSelectedConnectorId(event.currentTarget.value as BankConnectorId);
                  setConnectError("");
                }}
              >
                {connectors.map((connector) => (
                  <option key={connector.id} value={connector.id} disabled={!connector.available}>
                    {connector.name}
                    {connector.available ? "" : ` (${t("banking.connectFeedComingSoon")})`}
                  </option>
                ))}
              </NativeSelect>
            </div>

            {selectedConnector ? (
              <p id={`${id}-hint`} className="text-caption text-muted-foreground">
                {selectedConnector.setupHint}{" "}
                <a
                  href={selectedConnector.docsUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="underline hover:text-foreground"
                >
                  {t("banking.connectFeedDocsLink")}
                </a>
              </p>
            ) : null}

            <TextField
              id={`${id}-token`}
              type="password"
              autoComplete="off"
              aria-describedby={selectedConnector ? `${id}-hint` : undefined}
              label={t("banking.connectFeedTokenLabel")}
              placeholder={selectedConnector?.tokenPlaceholder}
              required
              disabled={connecting}
              value={token}
              onChange={(event) => setToken(event.currentTarget.value)}
            />

            <TextField
              id={`${id}-label`}
              label={t("banking.connectFeedDisplayNameOptional")}
              placeholder={selectedConnector?.name}
              maxLength={120}
              disabled={connecting}
              value={displayName}
              onChange={(event) => setDisplayName(event.currentTarget.value)}
            />

            <div className="grid gap-1.5">
              <label htmlFor={`${id}-days`} className="text-body font-medium">
                {t("banking.connectFeedInitialHistory")}
              </label>
              <NativeSelect
                id={`${id}-days`}
                value={initialSyncDays}
                disabled={connecting}
                onChange={(event) => setInitialSyncDays(event.currentTarget.value)}
              >
                <option value="30">{t("banking.connectFeedDays", { days: 30 })}</option>
                <option value="90">{t("banking.connectFeedDays", { days: 90 })}</option>
                <option value="180">{t("banking.connectFeedDays", { days: 180 })}</option>
                <option value="365">{t("banking.connectFeedDays", { days: 365 })}</option>
              </NativeSelect>
            </div>

            {connectError ? <Feedback tone="danger" title={connectError} /> : null}

            <div className="flex flex-wrap justify-end gap-2 pt-2">
              <Button type="button" disabled={connecting} onClick={closeConnectDialog}>
                {t("company.cancel")}
              </Button>
              <Button type="submit" variant="primary" loading={connecting} disabled={!token.trim()}>
                {t("banking.connectFeedSubmit")}
              </Button>
            </div>
          </form>
        </Dialog>
      ) : null}

      {reconnectTarget ? (
        <Dialog
          title={t("banking.reconnectFeedTitle", { name: reconnectTarget.displayName })}
          onClose={closeReconnectDialog}
        >
          <form onSubmit={submitReconnect} className="grid gap-4 p-6">
            {(() => {
              const descriptor = connectors.find((c) => c.id === reconnectTarget.connectorId);
              return descriptor ? (
                <p id={`${id}-reconnect-hint`} className="text-caption text-muted-foreground">
                  {descriptor.setupHint}
                </p>
              ) : null;
            })()}
            <TextField
              id={`${id}-reconnect-token`}
              type="password"
              autoComplete="off"
              aria-describedby={`${id}-reconnect-hint`}
              label={t("banking.connectFeedTokenLabel")}
              placeholder={
                connectors.find((c) => c.id === reconnectTarget.connectorId)?.tokenPlaceholder
              }
              required
              disabled={reconnecting}
              value={reconnectToken}
              onChange={(event) => setReconnectToken(event.currentTarget.value)}
            />
            {reconnectError ? <Feedback tone="danger" title={reconnectError} /> : null}
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" disabled={reconnecting} onClick={closeReconnectDialog}>
                {t("company.cancel")}
              </Button>
              <Button
                type="submit"
                variant="primary"
                loading={reconnecting}
                disabled={!reconnectToken.trim()}
              >
                {t("banking.reconnectFeedSubmit")}
              </Button>
            </div>
          </form>
        </Dialog>
      ) : null}

      {disconnectTarget ? (
        <Dialog
          title={t("banking.disconnectConfirmTitle", { name: disconnectTarget.displayName })}
          onClose={closeDisconnectDialog}
        >
          <div className="grid gap-4 p-6">
            <p className="text-body text-muted-foreground">{t("banking.disconnectConfirmBody")}</p>
            {disconnectError ? <Feedback tone="danger" title={disconnectError} /> : null}
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" disabled={disconnecting} onClick={closeDisconnectDialog}>
                {t("company.cancel")}
              </Button>
              <Button
                type="button"
                variant="danger"
                loading={disconnecting}
                onClick={() => void handleDisconnect()}
              >
                {t("banking.disconnectFeed")}
              </Button>
            </div>
          </div>
        </Dialog>
      ) : null}
    </section>
  );
}
