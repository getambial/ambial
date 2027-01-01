"use client";

import { t } from "@/i18n";
import { deserializeMoney } from "@ambial/core/money";
import { MoneyAmount } from "@/components/money/money-amount";
import { Landmark, Upload } from "lucide-react";
import { ButtonLink, EmptyState, PageHeader, Panel, SummaryList } from "@/components/ui";
import { CompanyPage } from "@/features/shell/company-page";
import { useOptionalShell } from "@/features/shell/shell-context";
import type { BankConnectionView, BankConnectorDescriptor } from "@/lib/bank-sync";
import { hasCompanyPermission } from "@/lib/company-capabilities";
import { formatDate } from "@/lib/format";
import { matchesWalletFilter, type ImportedWallet } from "@/lib/statement-import";
import { ConnectedFeeds, type FeedNotice } from "./connected-feeds";
import { WalletManagementControls } from "./wallet-management-controls";
import { WalletTable, walletKey } from "./wallet-table";

export function BankAccountsScreen({
  companyId,
  wallets,
  connections = [],
  connectors = [],
  schedulerDisabled = false,
  initialNotice = null,
  nowIso,
  selectedWalletKey,
}: {
  companyId: string;
  wallets: ImportedWallet[];
  connections?: BankConnectionView[];
  connectors?: BankConnectorDescriptor[];
  schedulerDisabled?: boolean;
  initialNotice?: FeedNotice | null;
  nowIso?: string;
  selectedWalletKey?: string;
}) {
  const shell = useOptionalShell();
  const canWriteBooks = shell
    ? hasCompanyPermission(shell.capabilities.role, "bookkeeping.write")
    : true;
  const canManageSettings = shell
    ? hasCompanyPermission(shell.capabilities.role, "settings.manage")
    : false;
  const base = `/app/companies/${companyId}`;
  const selected =
    (selectedWalletKey
      ? wallets.find((wallet) => matchesWalletFilter(selectedWalletKey, wallet))
      : undefined) ?? wallets[0];
  return (
    <CompanyPage>
      <PageHeader
        title={t("banking.bankAccounts")}
        actions={
          canWriteBooks ? (
            <>
              <ButtonLink
                href={`${base}/bank-accounts/stripe`}
                size="sm"
                variant="secondary"
                leadingIcon={<Upload />}
              >
                {t("banking.importStripePayouts")}
              </ButtonLink>
              <ButtonLink
                href={`${base}/bank-accounts/import`}
                size="sm"
                variant="primary"
                leadingIcon={<Upload />}
              >
                {t("banking.importStatement")}
              </ButtonLink>
            </>
          ) : undefined
        }
      />
      {connectors.length > 0 ? (
        <ConnectedFeeds
          companyId={companyId}
          connections={connections}
          connectors={connectors}
          schedulerDisabled={schedulerDisabled}
          initialNotice={initialNotice}
          nowIso={nowIso}
        />
      ) : null}
      {selected ? (
        <div className="grid gap-6">
          <div className="rounded-lg border border-border">
            <WalletTable
              wallets={wallets}
              companyId={companyId}
              selectedWalletKey={walletKey(selected)}
            />
          </div>
          <Panel className="grid gap-5 p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-section">{selected.account}</h2>
              <ButtonLink
                href={`${base}/transactions?wallet=${encodeURIComponent(walletKey(selected))}`}
                variant="secondary"
              >
                {t("banking.viewTransactions")}
              </ButtonLink>
            </div>
            <div className="grid gap-6 md:grid-cols-2">
              <SummaryList
                items={[
                  { label: t("banking.currency"), value: selected.currency },
                  {
                    label: t("banking.earliestTransaction"),
                    value: selected.earliestDate
                      ? formatDate(selected.earliestDate)
                      : t("banking.noTransactionsYet"),
                  },
                  {
                    label: t("banking.latestTransaction"),
                    value: selected.latestDate
                      ? formatDate(selected.latestDate)
                      : t("banking.noTransactionsYet"),
                  },
                  { label: t("banking.importedTransactions"), value: selected.rowCount },
                  {
                    label: t("banking.latestStatementBalance"),
                    value: selected.latestBalance ? (
                      <MoneyAmount value={deserializeMoney(selected.latestBalance)} />
                    ) : (
                      t("banking.unavailable")
                    ),
                    emphasis: true,
                  },
                ]}
              />
              <p className="text-caption text-muted-foreground">
                {selected.latestBalanceSource === "api" && selected.latestBalanceObservedAt
                  ? t("banking.theBalanceComesFromLiveSnapshot", {
                      date: `${formatDate(selected.latestBalanceObservedAt.slice(0, 10))} ${selected.latestBalanceObservedAt.slice(11, 16)} UTC`,
                    })
                  : t("banking.theStatementBalanceComesFromTheLatestImported")}
              </p>
            </div>
            <WalletManagementControls
              key={`${selected.walletId ?? walletKey(selected)}:${selected.account}`}
              companyId={companyId}
              selected={selected}
              wallets={wallets}
              canManageSettings={canManageSettings}
            />
          </Panel>
        </div>
      ) : (
        <div className="rounded-lg border border-border">
          <EmptyState
            icon={<Landmark />}
            title={t("banking.noBankAccountsYet")}
            description={
              !canWriteBooks
                ? t("banking.noBankAccountsViewer")
                : connectors.length > 0
                  ? t("banking.connectFeedOrImportHint")
                  : t("banking.importARevolutBusinessCsvToSeeIts")
            }
            action={
              canWriteBooks ? (
                <ButtonLink
                  href={`${base}/bank-accounts/import`}
                  variant="primary"
                  leadingIcon={<Upload />}
                >
                  {t("banking.importStatement")}
                </ButtonLink>
              ) : undefined
            }
          />
        </div>
      )}
    </CompanyPage>
  );
}
