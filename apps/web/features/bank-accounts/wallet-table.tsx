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
import type { ImportedWallet } from "@/lib/statement-import";

export function walletKey(wallet: Pick<ImportedWallet, "account" | "currency" | "provider">) {
  return JSON.stringify([wallet.provider ?? "revolut", wallet.account, wallet.currency]);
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
        {wallets.map((wallet) => (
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
              <p className="text-caption text-muted-foreground">
                {wallet.provider === "csv"
                  ? t("reports.cashCsvProvider")
                  : t("reports.cashRevolutProvider")}{" "}
                · {wallet.currency}
              </p>
            </TableCell>
            <TableCell align="end">
              {wallet.latestBalance ? (
                <MoneyAmount value={deserializeMoney(wallet.latestBalance)} />
              ) : (
                t("banking.unavailable")
              )}
            </TableCell>
            <TableCell className="text-muted-foreground max-sm:hidden">
              {formatDate(wallet.latestDate)}
            </TableCell>
            <TableCell align="end" className="max-md:hidden">
              {wallet.rowCount}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
