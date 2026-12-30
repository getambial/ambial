"use client";
import { ReportHeader } from "./report-header";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, useOptimistic, useTransition } from "react";
import { DateRangePicker, Input } from "@/components/ui";
import { CompanyPage } from "@/features/shell/company-page";
import { useCompany, useShell } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import { formatDate } from "@/lib/format";
import { isValidDateRange, type DateRange } from "@/lib/date-range";

export function ReportDetail({
  title,
  today,
  period,
  asOf,
  actions,
  children,
}: {
  title: string;
  today: string;
  period: DateRange;
  asOf?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const { companyName } = useCompany();
  const { company } = useShell();
  const params = useSearchParams(),
    pathname = usePathname(),
    router = useRouter();
  const [pending, start] = useTransition();
  const [range, setRange] = useOptimistic(period);
  const [date, setDate] = useOptimistic(asOf);
  function update(next: DateRange) {
    const q = new URLSearchParams(params.toString());
    if (asOf) q.set("asOf", next.to);
    else {
      q.delete("month");
      q.set("from", next.from);
      q.set("to", next.to);
    }
    start(() => {
      if (asOf) setDate(next.to);
      else setRange(next);
      router.push(`${pathname}?${q.toString()}`, { scroll: false });
    });
  }
  return (
    <CompanyPage>
      <ReportHeader
        period={period}
        currency={params.get("currency")}
        wallet={params.get("wallet")}
        asOf={asOf}
      />
      <div className="mb-6">
        <div className="hidden print:block">
          <h1>{title}</h1>
          <p>{companyName}</p>
          <p>
            {asOf
              ? t("reportDetails.asAtDate", { date: formatDate(asOf) })
              : t("reportDetails.range", {
                  from: formatDate(period.from),
                  to: formatDate(period.to),
                })}
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-2 print:hidden">
          {asOf ? (
            <label htmlFor="report-cutoff" className="grid gap-1 text-caption">
              {t("reportDetails.asAt")}
              <Input
                id="report-cutoff"
                type="date"
                value={date}
                max={today}
                onChange={(e) => {
                  const value = e.currentTarget.value;
                  if (isValidDateRange({ from: value, to: value }, today))
                    update({ from: value, to: value });
                }}
              />
            </label>
          ) : (
            <DateRangePicker
              value={range}
              today={today}
              financialYearEnd={company.financialYearEnd}
              onChange={update}
            />
          )}
          {actions}
        </div>
      </div>
      <div aria-busy={pending}>{children}</div>
    </CompanyPage>
  );
}
