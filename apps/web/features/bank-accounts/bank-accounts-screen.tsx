import { t } from "@/i18n";
import { deserializeMoney } from "@ambial/core/money";
import { MoneyAmount } from "@/components/money/money-amount";
import { Landmark, Upload } from "lucide-react";
import { ButtonLink, EmptyState, PageHeader, Panel, SummaryList } from "@/components/ui";
import { CompanyPage } from "@/features/shell/company-page";
import type { ImportedWallet } from "@/lib/statement-import";
import { formatDate } from "@/lib/format";
import { WalletTable, walletKey } from "./wallet-table";

export function BankAccountsScreen({
  companyId,
  wallets,
  selectedWalletKey,
}: {
  companyId: string;
  wallets: ImportedWallet[];
  selectedWalletKey?: string;
}) {
  const base = `/app/companies/${companyId}`;
  const selected = wallets.find((wallet) => walletKey(wallet) === selectedWalletKey) ?? wallets[0];
  return (
    <CompanyPage>
      <PageHeader
        title={t("banking.bankAccounts")}
        actions={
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
        }
      />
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
                    value: formatDate(selected.earliestDate),
                  },
                  { label: t("banking.latestTransaction"), value: formatDate(selected.latestDate) },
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
                {t("banking.theStatementBalanceComesFromTheLatestImported")}
              </p>
            </div>
          </Panel>
        </div>
      ) : (
        <div className="rounded-lg border border-border">
          <EmptyState
            icon={<Landmark />}
            title={t("banking.noBankAccountsYet")}
            description={t("banking.importARevolutBusinessCsvToSeeIts")}
            action={
              <ButtonLink
                href={`${base}/bank-accounts/import`}
                variant="primary"
                leadingIcon={<Upload />}
              >
                {t("banking.importStatement")}
              </ButtonLink>
            }
          />
        </div>
      )}
    </CompanyPage>
  );
}
