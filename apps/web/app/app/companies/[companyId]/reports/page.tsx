import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ReportOverviewScreen } from "@/features/reports/report-overview";
import { reportError, reportUser } from "./report-route";
import { t } from "@/i18n";
import { reportPeriod, type ReportQuery } from "@/lib/reports";
import { loadReportOverview } from "@/server/reports";

export const metadata: Metadata = { title: t("app.reportsTitle") };

export default async function ReportsPage({
  params,
  searchParams,
}: {
  params: Promise<{ companyId: string }>;
  searchParams: Promise<ReportQuery & { currency?: string }>;
}) {
  const [userId, { companyId }, query] = await Promise.all([reportUser(), params, searchParams]);
  const today = new Date().toISOString().slice(0, 10);
  const period = reportPeriod(query, today);
  if (!period) notFound();
  const report = await loadReportOverview(userId, companyId, period).catch(reportError);
  return (
    <ReportOverviewScreen
      report={report}
      today={today}
      initialCurrency={typeof query.currency === "string" ? query.currency : undefined}
    />
  );
}
