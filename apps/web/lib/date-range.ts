import { t } from "@/i18n";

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

export function dateRangePresets(today: string) {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const from = monthStart(year, month);
  const lastDay = new Date(`${from}T00:00:00Z`);
  lastDay.setUTCDate(0);
  const lastMonthEnd = lastDay.toISOString().slice(0, 10);
  return [
    { label: t("controls.thisYear"), range: { from: monthStart(year, 1), to: today } },
    {
      label: t("controls.lastYear"),
      range: { from: monthStart(year - 1, 1), to: `${String(year - 1).padStart(4, "0")}-12-31` },
    },
    { label: t("controls.thisMonth"), range: { from, to: today } },
    {
      label: t("controls.lastMonth"),
      range: { from: `${lastMonthEnd.slice(0, 7)}-01`, to: lastMonthEnd },
    },
  ].filter(({ range }) => isValidDateRange(range, today));
}

export function calendarQuarters(year: number, today: string) {
  return [
    t("controls.quarterOneMonths"),
    t("controls.quarterTwoMonths"),
    t("controls.quarterThreeMonths"),
    t("controls.quarterFourMonths"),
  ].map((months, i) => {
    const from = monthStart(year, i * 3 + 1);
    const end = from.slice(0, 5) + ["03-31", "06-30", "09-30", "12-31"][i];
    return {
      label: t("controls.quarter", { number: i + 1 }),
      months,
      range: { from, to: end > today && from <= today ? today : end },
      disabled: from > today,
    };
  });
}
