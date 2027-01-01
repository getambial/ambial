import { t } from "@/i18n";
import { deserializeMoney } from "@ambial/core/money";
import { MoneyAmount } from "@/components/money/money-amount";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableRowLink,
} from "@/components/ui/table";
import { formatDate } from "@/lib/format";
import { statementProviderLabel } from "@/lib/provider-label";
import { encodeWalletKey, type ImportedWallet } from "@/lib/statement-import";

export function walletKey(
  wallet: Pick<ImportedWallet, "walletId" | "account" | "currency" | "provider">,
) {
  return encodeWalletKey(wallet);
}

export function walletHref(companyId: string, wallet: ImportedWallet) {
  return `/app/companies/${companyId}/bank-accounts?wallet=${encodeURIComponent(walletKey(wallet))}`;
}

export function WalletTable({
  wallets,
  companyId,
  selectedWalletKey,
}: {
  wallets: ImportedWallet[];
  companyId?: string;
  selectedWalletKey?: string;
}) {
  const nameCurrencyCounts = new Map<string, number>();
  for (const wallet of wallets) {
    const k = `${wallet.account}\0${wallet.currency}`;
    nameCurrencyCounts.set(k, (nameCurrencyCounts.get(k) ?? 0) + 1);
  }
  return (
    <Table aria-label={t("banking.importedWallets")}>
      <TableHeader>
        <TableRow>
          <TableHead>{t("banking.wallet")}</TableHead>
          <TableHead align="end">{t("banking.latestStatementBalance")}</TableHead>
          <TableHead className="max-sm:hidden">{t("banking.latestTransaction")}</TableHead>
          <TableHead align="end" className="max-md:hidden">
            {t("banking.transactions")}
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {wallets.map((wallet) => {
          const isDuplicate =
            (nameCurrencyCounts.get(`${wallet.account}\0${wallet.currency}`) ?? 0) > 1;
          const sources = wallet.sources ?? [];
          const subtitle =
            sources.length > 1
              ? `${sources.map((src) => `${statementProviderLabel(src.provider)}: ${src.account}`).join(", ")} · ${wallet.currency}`
              : isDuplicate && sources[0]
                ? `${statementProviderLabel(sources[0].provider)} · ${sources[0].account} · ${wallet.currency}`
                : `${statementProviderLabel(wallet.provider)} · ${wallet.currency}`;
          return (
            <TableRow
              key={walletKey(wallet)}
              interactive={Boolean(companyId)}
              selected={selectedWalletKey === walletKey(wallet)}
            >
              <TableCell>
                {companyId ? (
                  <TableRowLink
                    href={walletHref(companyId, wallet)}
                    current={selectedWalletKey === walletKey(wallet)}
                    scroll={false}
                    replace
                  >
                    {wallet.account}
                  </TableRowLink>
                ) : (
                  <p className="font-medium">{wallet.account}</p>
                )}
                <p className="text-caption text-muted-foreground">{subtitle}</p>
              </TableCell>
              <TableCell align="end">
                {wallet.latestBalance ? (
                  <MoneyAmount value={deserializeMoney(wallet.latestBalance)} />
                ) : (
                  t("banking.unavailable")
                )}
              </TableCell>
              <TableCell className="text-muted-foreground max-sm:hidden">
                {wallet.latestDate ? formatDate(wallet.latestDate) : t("banking.noTransactionsYet")}
              </TableCell>
              <TableCell align="end" className="max-md:hidden">
                {wallet.rowCount}
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}
