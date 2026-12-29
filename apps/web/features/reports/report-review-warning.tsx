"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { Feedback } from "@/components/ui";
import { useCompany } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import type { ReportPeriod } from "@/lib/reports";

export function ReportReviewWarning({
  count,
  period,
  compact = false,
}: {
  count: number;
  period: ReportPeriod;
  compact?: boolean;
}) {
  const { path } = useCompany();
  const pathname = usePathname();
  const params = useSearchParams();
  if (count === 0) return null;
  const reportQuery = new URLSearchParams(params.toString());
  reportQuery.delete("month");
  reportQuery.set("from", period.from);
  reportQuery.set("to", period.to);
  const query = new URLSearchParams({
    view: "review",
    from: period.from,
    to: period.to,
    reviewScope: "report",
    returnTo: `${pathname}?${reportQuery}`,
  });
  const link = (
    <Link href={path(`/transactions?${query}`)} className="font-medium underline">
      {t("reports.overviewReviewTransactions")}
    </Link>
  );
  if (compact) {
    return (
      <p className="text-caption text-muted-foreground">
        {t("reports.partialFigures", { count })} {link}
      </p>
    );
  }
  return (
    <Feedback tone="warning" title={t("reports.overviewReviewTitle")}>
      <p>{t("reports.partialFigures", { count })}</p>
      {link}
    </Feedback>
  );
}
