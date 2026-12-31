import type { CountryPackRegistry } from "@ambial/core/country";
import type { BusinessProfile } from "./business-profile";
import { countryPackRegistry } from "./country-packs";
import { type AppCurrency, isAppCurrency } from "./currencies";

export type FinancialYearEnd = {
  month: number;
  day: number;
};

export type FinancialYearRange = {
  from: string;
  to: string;
  endYear: number;
  label: string;
};

export type FinancialQuarter = {
  number: 1 | 2 | 3 | 4;
  from: string;
  to: string;
  /** True when the quarter starts strictly after the reference date. */
  disabled: boolean;
  /** Effective end date clamped to the reference date when the quarter is in progress. */
  clampedTo: string;
};

export const CALENDAR_YEAR_END: FinancialYearEnd = { month: 12, day: 31 };
export const UK_COMPANY_DEFAULT_YEAR_END: FinancialYearEnd = { month: 3, day: 31 };
export const UK_TAX_YEAR_END: FinancialYearEnd = { month: 4, day: 5 };

export const COMMON_FINANCIAL_YEAR_ENDS: readonly FinancialYearEnd[] = [
  { month: 3, day: 31 },
  { month: 4, day: 5 },
  { month: 6, day: 30 },
  { month: 9, day: 30 },
  { month: 12, day: 31 },
];

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

export function maxDaysInMonth(month: number): number {
  if (month === 2) return 29;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

function daysInMonth(year: number, month: number): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month, 0);
  return date.getUTCDate();
}

export function isValidFinancialYearEnd(value: unknown): value is FinancialYearEnd {
  if (!value || typeof value !== "object") return false;
  const { month, day } = value as { month?: unknown; day?: unknown };
  if (
    typeof month !== "number" ||
    typeof day !== "number" ||
    !Number.isInteger(month) ||
    !Number.isInteger(day)
  ) {
    return false;
  }
  return month >= 1 && month <= 12 && day >= 1 && day <= maxDaysInMonth(month);
}

export function isCalendarYearEnd(fye: FinancialYearEnd): boolean {
  return fye.month === 12 && fye.day === 31;
}

export function sameFinancialYearEnd(a: FinancialYearEnd, b: FinancialYearEnd): boolean {
  return a.month === b.month && a.day === b.day;
}

export function defaultFinancialYearEnd(
  profile: BusinessProfile | null | undefined,
  registry: CountryPackRegistry = countryPackRegistry,
): FinancialYearEnd {
  if (profile?.countryCode) {
    const fye = registry.getDefaultFiscalYearEnd(
      profile.countryCode.trim().toUpperCase(),
      profile.businessType,
    );
    if (fye && isValidFinancialYearEnd(fye)) {
      return { month: fye.month, day: fye.day };
    }
  }
  return CALENDAR_YEAR_END;
}

export function defaultReportingCurrency(
  profile: BusinessProfile | null | undefined,
  registry: CountryPackRegistry = countryPackRegistry,
): AppCurrency {
  const packCurrency = profile?.countryCode
    ? registry.get(profile.countryCode.trim().toUpperCase())?.defaultCurrency
    : undefined;
  return isAppCurrency(packCurrency) ? packCurrency : "GBP";
}

function isMonthEnd(fye: FinancialYearEnd): boolean {
  if (fye.month === 2) return fye.day >= 28;
  return fye.day === maxDaysInMonth(fye.month);
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatIso(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${pad2(month)}-${pad2(day)}`;
}

function addDays(isoDate: string, delta: number): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

/** Resolves the ISO end date for a financial year ending in `endYear`. */
export function financialYearEndDate(endYear: number, fye: FinancialYearEnd): string {
  const day = isMonthEnd(fye)
    ? daysInMonth(endYear, fye.month)
    : Math.min(fye.day, daysInMonth(endYear, fye.month));
  return formatIso(endYear, fye.month, day);
}

export function financialYearForEndYear(
  endYear: number,
  fye: FinancialYearEnd,
): FinancialYearRange {
  const to = financialYearEndDate(endYear, fye);
  const from = addDays(financialYearEndDate(endYear - 1, fye), 1);
  const startYear = from.slice(0, 4);
  const finishYear = to.slice(0, 4);
  const label = startYear === finishYear ? finishYear : `FY ${startYear}/${finishYear.slice(2)}`;
  return { from, to, endYear, label };
}

export function financialYearContaining(
  isoDate: string,
  fye: FinancialYearEnd,
): FinancialYearRange {
  const calYear = Number(isoDate.slice(0, 4));
  const candidateEnd = financialYearEndDate(calYear, fye);
  const endYear = isoDate <= candidateEnd ? calYear : calYear + 1;
  return financialYearForEndYear(endYear, fye);
}

export function previousFinancialYear(isoDate: string, fye: FinancialYearEnd): FinancialYearRange {
  const current = financialYearContaining(isoDate, fye);
  return financialYearForEndYear(current.endYear - 1, fye);
}

function shiftMonthDate(
  year: number,
  month: number,
  day: number,
  deltaMonths: number,
  preserveMonthEnd: boolean,
): string {
  const total = year * 12 + (month - 1) + deltaMonths;
  const shiftedYear = Math.floor(total / 12);
  const shiftedMonth = (((total % 12) + 12) % 12) + 1;
  const maxDay = daysInMonth(shiftedYear, shiftedMonth);
  const resolvedDay = preserveMonthEnd ? maxDay : Math.min(day, maxDay);
  return formatIso(shiftedYear, shiftedMonth, resolvedDay);
}

/** Computes 4 contiguous quarters partitioning `financialYearForEndYear(endYear, fye)`. */
export function financialQuarters(
  endYear: number,
  fye: FinancialYearEnd,
  today: string,
): FinancialQuarter[] {
  const monthEnd = isMonthEnd(fye);
  const priorEnd = financialYearEndDate(endYear - 1, fye);
  const q1End = shiftMonthDate(endYear, fye.month, fye.day, -9, monthEnd);
  const q2End = shiftMonthDate(endYear, fye.month, fye.day, -6, monthEnd);
  const q3End = shiftMonthDate(endYear, fye.month, fye.day, -3, monthEnd);
  const q4End = financialYearEndDate(endYear, fye);
  const spans: readonly [1 | 2 | 3 | 4, string, string][] = [
    [1, priorEnd, q1End],
    [2, q1End, q2End],
    [3, q2End, q3End],
    [4, q3End, q4End],
  ];

  return spans.map(([number, prevEnd, to]) => {
    const from = addDays(prevEnd, 1);
    const disabled = from > today;
    const clampedTo = to > today && !disabled ? today : to;
    return { number, from, to, disabled, clampedTo };
  });
}

/** Returns the end date of the last completed financial quarter strictly before `today`. */
export function endOfLastFinancialQuarter(today: string, fye: FinancialYearEnd): string {
  const current = financialYearContaining(today, fye);
  const candidates = [
    ...financialQuarters(current.endYear - 1, fye, today),
    ...financialQuarters(current.endYear, fye, today),
  ].filter((q) => q.to < today);
  const latest = candidates.at(-1);
  return latest ? latest.to : previousFinancialYear(today, fye).to;
}

/** Returns the end date of the last completed financial year strictly before `today`. */
export function endOfLastFinancialYear(today: string, fye: FinancialYearEnd): string {
  return previousFinancialYear(today, fye).to;
}

export function formatFinancialYearEnd(fye: FinancialYearEnd): string {
  const monthName = SHORT_MONTHS[fye.month - 1] ?? "";
  return `${fye.day} ${monthName}`;
}

export function formatQuarterSpan(from: string, to: string, fye: FinancialYearEnd): string {
  const fromMonth = SHORT_MONTHS[Number(from.slice(5, 7)) - 1] ?? "";
  const toMonth = SHORT_MONTHS[Number(to.slice(5, 7)) - 1] ?? "";
  if (isMonthEnd(fye)) {
    return `${fromMonth} to ${toMonth}`;
  }
  const fromDay = Number(from.slice(8, 10));
  const toDay = Number(to.slice(8, 10));
  return `${fromDay} ${fromMonth} to ${toDay} ${toMonth}`;
}
