import { t } from "@/i18n";
import {
  CALENDAR_YEAR_END,
  type FinancialYearEnd,
  financialQuarters,
  financialYearContaining,
  formatQuarterSpan,
  isCalendarYearEnd,
  previousFinancialYear,
} from "./financial-year";

export type DateRange = { from: string; to: string };

function isCalendarDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function isValidDateRange(range: DateRange, today: string) {
  return (
    isCalendarDate(range.from) &&
    isCalendarDate(range.to) &&
    range.from <= range.to &&
    range.to <= today
  );
}

function monthStart(year: number, month: number) {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-01`;
}

export function monthRange(month: string, today: string): DateRange | null {
  const from = `${month}-01`;
  if (!isCalendarDate(from) || from > today) return null;
  if (month === today.slice(0, 7)) return { from, to: today };
  const last = new Date(`${from}T00:00:00Z`);
  last.setUTCMonth(last.getUTCMonth() + 1, 0);
  return { from, to: last.toISOString().slice(0, 10) };
}

export function dateRangePresets(today: string, fye: FinancialYearEnd = CALENDAR_YEAR_END) {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const from = monthStart(year, month);
  const lastDay = new Date(`${from}T00:00:00Z`);
  lastDay.setUTCDate(0);
  const lastMonthEnd = lastDay.toISOString().slice(0, 10);
  const currentFy = financialYearContaining(today, fye);
  const prevFy = previousFinancialYear(today, fye);
  const calendar = isCalendarYearEnd(fye);
  return [
    {
      label: calendar ? t("controls.thisYear") : t("controls.thisFinancialYear"),
      range: { from: currentFy.from, to: today },
    },
    {
      label: calendar ? t("controls.lastYear") : t("controls.lastFinancialYear"),
      range: { from: prevFy.from, to: prevFy.to },
    },
    { label: t("controls.thisMonth"), range: { from, to: today } },
    {
      label: t("controls.lastMonth"),
      range: { from: `${lastMonthEnd.slice(0, 7)}-01`, to: lastMonthEnd },
    },
  ].filter(({ range }) => isValidDateRange(range, today));
}

export function periodQuarters(endYear: number, today: string, fye: FinancialYearEnd) {
  return financialQuarters(endYear, fye, today).map((quarter) => ({
    label: t("controls.quarter", { number: quarter.number }),
    months: formatQuarterSpan(quarter.from, quarter.to, fye),
    range: { from: quarter.from, to: quarter.clampedTo },
    disabled: quarter.disabled,
  }));
}

export function calendarQuarters(year: number, today: string) {
  return periodQuarters(year, today, CALENDAR_YEAR_END);
}
