"use client";
import type { DirectorLoanEntry } from "@/lib/loan-repayments";
import Link from "next/link";
import { useCompany } from "@/features/shell/shell-context";
import { walletKey } from "@/features/bank-accounts/wallet-table";
import { deserializeMoney, type SerializedMoney } from "@ambial/core/money";
import { MoneyAmount } from "@/components/money/money-amount";
import { Table, TableRow, TableHead, TableHeader, TableBody, TableCell } from "@/components/ui";
import { formatDate } from "@/lib/format";
import { t } from "@/i18n";
import type { CompanyReport } from "@/lib/reports";
export function ReportAmount({ value }: { value: SerializedMoney | null }) {
  return value ? (
    <MoneyAmount value={deserializeMoney(value)} />
  ) : (
    <span>{t("reports.notAvailable")}</span>
  );
}
export function BankStatements({ rows }: { rows: CompanyReport["bankStatements"] }) {
  const { path } = useCompany();
  return (
    <Table aria-label={t("reports.bankStatements")}>
      <TableHeader>
        <TableRow>
          <TableHead>{t("reports.wallet")}</TableHead>
          <TableHead align="end">{t("reports.opening")}</TableHead>
          <TableHead align="end">{t("reports.moneyIn")}</TableHead>
          <TableHead align="end">{t("reports.moneyOut")}</TableHead>
          <TableHead align="end">{t("reports.closing")}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((statement) => (
          <TableRow key={walletKey(statement)}>
            <TableCell className="font-medium">
              <Link
                className="hover:underline focus-visible:underline"
                href={path(`/bank-accounts?wallet=${encodeURIComponent(walletKey(statement))}`)}
              >
                {statement.account} · {statement.currency}
              </Link>
              <div className="text-caption font-normal text-muted-foreground">
                {t("reports.statementPeriod", {
                  from: formatDate(statement.firstDate),
                  to: formatDate(statement.lastDate),
                  count: statement.rowCount,
                })}
              </div>
            </TableCell>
            <TableCell align="end">
              <ReportAmount value={statement.opening} />
            </TableCell>
            <TableCell align="end">
              <ReportAmount value={statement.moneyIn} />
            </TableCell>
            <TableCell align="end">
              <ReportAmount value={statement.moneyOut} />
            </TableCell>
            <TableCell align="end" className="font-medium">
              <ReportAmount value={statement.closing} />
            </TableCell>
          </TableRow>
        ))}
        {rows.length === 0 ? (
          <TableRow>
            <TableCell colSpan={5} className="py-4 text-muted-foreground">
              {t("reports.noStatementTransactionsImportedForThisPeriod")}
            </TableCell>
          </TableRow>
        ) : null}
      </TableBody>
    </Table>
  );
}
export function DirectorLoans({
  rows,
  entries = [],
}: {
  rows: CompanyReport["directorLoanTotals"];
  entries?: DirectorLoanEntry[];
}) {
  const { path } = useCompany();
  if (!rows.length) return <p>{t("reportDetails.emptyLoans")}</p>;
  return (
    <div className="grid gap-6">
      <Table aria-label={t("reports.directorLoans")}>
        <TableHeader>
          <TableRow>
            <TableHead>{t("reports.currency")}</TableHead>
            <TableHead align="end">{t("reports.lentToCompany")}</TableHead>
            <TableHead align="end">{t("reports.paidPersonally")}</TableHead>
            <TableHead align="end">{t("reports.repaid")}</TableHead>
            <TableHead align="end">{t("reports.stillOwed")}</TableHead>
            <TableHead align="end">{t("reports.overpaid")}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map(({ lent, paidPersonally, repaid, owed, overpaid }) => (
            <TableRow key={owed.currency}>
              <TableCell>{owed.currency}</TableCell>
              <TableCell align="end">
                <ReportAmount value={lent} />
              </TableCell>
              <TableCell align="end">
                <ReportAmount
                  value={paidPersonally ?? { currency: owed.currency, minorUnits: "0" }}
                />
              </TableCell>
              <TableCell align="end">
                <ReportAmount value={repaid} />
              </TableCell>
              <TableCell align="end">
                <ReportAmount value={owed} />
              </TableCell>
              <TableCell align="end">
                <ReportAmount value={overpaid ?? { currency: owed.currency, minorUnits: "0" }} />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {entries.length > 0 && (
        <section className="grid gap-3">
          <h2>{t("reportDetails.loanEntries")}</h2>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t("reports.item")}</TableHead>
                <TableHead>{t("reports.director")}</TableHead>
                <TableHead>{t("reports.date")}</TableHead>
                <TableHead>{t("reports.type")}</TableHead>
                <TableHead align="end">{t("reports.signedAmount")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {entries.map((row) => (
                <TableRow key={row.kind + row.id}>
                  <TableCell>
                    <Link
                      className="font-medium hover:underline"
                      href={path(
                        row.kind === "opening-balance"
                          ? "/settings#opening-balances"
                          : `/transactions?${row.kind === "personal-expense" ? "personalExpense=" : "item="}${encodeURIComponent(row.id)}`,
                      )}
                    >
                      {row.label}
                    </Link>
                  </TableCell>
                  <TableCell>{row.partyName ?? t("reports.notAvailable")}</TableCell>
                  <TableCell>{formatDate(row.date)}</TableCell>
                  <TableCell>
                    {t(
                      row.kind === "advance"
                        ? "reports.lentToCompany"
                        : row.kind === "repayment"
                          ? "reports.repaid"
                          : row.kind === "opening-balance"
                            ? "reports.openingBalance"
                            : "reports.paidPersonally",
                    )}
                  </TableCell>
                  <TableCell align="end">
                    <ReportAmount value={row.amount} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </section>
      )}
    </div>
  );
}
