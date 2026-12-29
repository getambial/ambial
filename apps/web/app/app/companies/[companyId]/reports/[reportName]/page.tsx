import { ProfitAndLoss } from "@/features/reports/profit-and-loss";
import { notFound } from "next/navigation";
import { reportUser, reportError } from "../report-route";
import { ReportDetail } from "@/features/reports/report-detail";
import { BalanceSheet, BalanceSheetActions } from "@/features/reports/balance-sheet";
import { BankStatements, DirectorLoans } from "@/features/reports/report-tables";
import { VatReturn, VatReturnActions } from "@/features/reports/vat-return";
import { t } from "@/i18n";
import { reportPeriod, type ReportQuery } from "@/lib/reports";
import { isValidDateRange } from "@/lib/date-range";
import { loadBalanceSheet } from "@/server/balance-sheet";
import { loadDirectorLoanReport } from "@/server/director-loans";
import { listStatementReport } from "@/server/imports/statements";
import { loadProfitAndLoss } from "@/server/reports";
import { loadUkVatReturn } from "@/server/vat-return";

type Query = ReportQuery & { currency?: string; category?: string; asOf?: string };
export default async function ReportPage({
  params,
  searchParams,
}: {
  params: Promise<{ companyId: string; reportName: string }>;
  searchParams: Promise<Query>;
}) {
  const [userId, { companyId, reportName }, query] = await Promise.all([
    reportUser(),
    params,
    searchParams,
  ]);
  const today = new Date().toISOString().slice(0, 10);
  const period = reportPeriod(query, today);
  if (!period) notFound();
  if (
    (query.currency !== undefined && typeof query.currency !== "string") ||
    (query.category !== undefined && typeof query.category !== "string")
  )
    notFound();
  const common = { today, period };
  if (reportName === "profit-and-loss") {
    const data = await loadProfitAndLoss(userId, companyId, period).catch(reportError);
    return (
      <ReportDetail {...common} title={t("reports.profitAndLoss")}>
        <ProfitAndLoss
          {...data}
          period={period}
          currency={query.currency}
          category={query.category}
        />
      </ReportDetail>
    );
  }
  if (reportName === "bank-statements") {
    const rows = await listStatementReport(userId, companyId, period.from, period.to).catch(
      reportError,
    );
    return (
      <ReportDetail {...common} title={t("reports.bankStatements")}>
        <BankStatements rows={rows} />
      </ReportDetail>
    );
  }
  if (reportName === "vat-return") {
    const report = await loadUkVatReturn(userId, companyId, period).catch(reportError);
    return (
      <ReportDetail
        {...common}
        title={t("reports.vatReturn")}
        actions={<VatReturnActions report={report} />}
      >
        <VatReturn report={report} />
      </ReportDetail>
    );
  }
  const asOf = query.asOf ?? period.to;
  if (typeof asOf !== "string" || !isValidDateRange({ from: asOf, to: asOf }, today)) notFound();
  if (reportName === "balance-sheet") {
    const sheet = await loadBalanceSheet(userId, companyId, asOf).catch(reportError);
    return (
      <ReportDetail
        {...common}
        asOf={asOf}
        title={t("reports.balanceSheet")}
        actions={<BalanceSheetActions balanceSheet={sheet} asOf={asOf} />}
      >
        <BalanceSheet balanceSheet={sheet} />
      </ReportDetail>
    );
  }
  if (reportName === "director-loans") {
    const { totals, entries } = await loadDirectorLoanReport(userId, companyId, asOf).catch(
      reportError,
    );
    return (
      <ReportDetail {...common} asOf={asOf} title={t("reports.directorLoans")}>
        <DirectorLoans rows={totals} entries={entries} />
      </ReportDetail>
    );
  }
  notFound();
}
