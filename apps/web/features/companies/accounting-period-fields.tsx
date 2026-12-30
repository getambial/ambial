"use client";

import { useId } from "react";
import { Button, NativeSelect } from "@/components/ui";
import { t } from "@/i18n";
import { type AppCurrency, appCurrencies } from "@/lib/currencies";
import {
  COMMON_FINANCIAL_YEAR_ENDS,
  type FinancialYearEnd,
  financialYearContaining,
  formatFinancialYearEnd,
  maxDaysInMonth,
  sameFinancialYearEnd,
  UK_TAX_YEAR_END,
} from "@/lib/financial-year";
import { formatDate } from "@/lib/format";

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

const CURRENCY_LABELS: Record<AppCurrency, string> = {
  GBP: t("company.currencyGbp"),
  EUR: t("company.currencyEur"),
  USD: t("company.currencyUsd"),
};

export function AccountingPeriodFields({
  reportingCurrency,
  financialYearEnd,
  onReportingCurrencyChange,
  onFinancialYearEndChange,
  lockDate = null,
  today,
  disabled = false,
  includeFormNames = false,
}: {
  reportingCurrency: AppCurrency;
  financialYearEnd: FinancialYearEnd;
  onReportingCurrencyChange: (currency: AppCurrency) => void;
  onFinancialYearEndChange: (fye: FinancialYearEnd) => void;
  lockDate?: string | null;
  today?: string;
  disabled?: boolean;
  includeFormNames?: boolean;
}) {
  const id = useId();
  const referenceDate = today ?? new Date().toISOString().slice(0, 10);
  const currentFy = financialYearContaining(referenceDate, financialYearEnd);
  const maxDay = maxDaysInMonth(financialYearEnd.month);
  const currencyLocked = Boolean(lockDate);

  function changeMonth(nextMonth: number) {
    const nextMax = maxDaysInMonth(nextMonth);
    const wasMonthEnd =
      financialYearEnd.month === 2
        ? financialYearEnd.day >= 28
        : financialYearEnd.day === maxDaysInMonth(financialYearEnd.month);
    const nextDay = wasMonthEnd
      ? nextMonth === 2
        ? 28
        : nextMax
      : Math.min(financialYearEnd.day, nextMonth === 2 ? 28 : nextMax);
    onFinancialYearEndChange({ month: nextMonth, day: nextDay });
  }

  return (
    <div className="grid gap-4">
      <div className="grid gap-1.5">
        <label htmlFor={`${id}-currency`} className="text-body font-medium">
          {t("company.reportingCurrency")}
        </label>
        <NativeSelect
          id={`${id}-currency`}
          name={includeFormNames && !currencyLocked ? "reportingCurrency" : undefined}
          value={reportingCurrency}
          disabled={disabled || currencyLocked}
          onChange={(event) => onReportingCurrencyChange(event.currentTarget.value as AppCurrency)}
        >
          {appCurrencies.map((code) => (
            <option key={code} value={code}>
              {CURRENCY_LABELS[code]}
            </option>
          ))}
        </NativeSelect>
        {includeFormNames && currencyLocked ? (
          <input type="hidden" name="reportingCurrency" value={reportingCurrency} />
        ) : null}
        <p className="text-caption text-muted-foreground">
          {currencyLocked && lockDate
            ? t("company.reportingCurrencyLockedHint", { date: formatDate(lockDate) })
            : t("company.reportingCurrencyHint")}
        </p>
      </div>

      <div className="grid gap-2">
        <div>
          <p className="text-body font-medium text-foreground">{t("company.financialYearEnd")}</p>
          <p className="mt-0.5 text-caption text-muted-foreground">
            {t("company.financialYearEndHint")}
          </p>
        </div>

        <div className="grid grid-cols-[110px_minmax(0,1fr)] gap-3 sm:max-w-[340px]">
          <div className="grid gap-1">
            <label htmlFor={`${id}-fye-day`} className="text-caption font-medium">
              {t("company.financialYearEndDay")}
            </label>
            <NativeSelect
              id={`${id}-fye-day`}
              name={includeFormNames ? "financialYearEndDay" : undefined}
              value={String(financialYearEnd.day)}
              disabled={disabled}
              onChange={(event) =>
                onFinancialYearEndChange({
                  month: financialYearEnd.month,
                  day: Number(event.currentTarget.value),
                })
              }
            >
              {Array.from({ length: maxDay }, (_, i) => i + 1).map((day) => (
                <option key={day} value={day}>
                  {day}
                </option>
              ))}
            </NativeSelect>
          </div>

          <div className="grid gap-1">
            <label htmlFor={`${id}-fye-month`} className="text-caption font-medium">
              {t("company.financialYearEndMonth")}
            </label>
            <NativeSelect
              id={`${id}-fye-month`}
              name={includeFormNames ? "financialYearEndMonth" : undefined}
              value={String(financialYearEnd.month)}
              disabled={disabled}
              onChange={(event) => changeMonth(Number(event.currentTarget.value))}
            >
              {MONTHS.map((label, index) => (
                <option key={label} value={index + 1}>
                  {label}
                </option>
              ))}
            </NativeSelect>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {COMMON_FINANCIAL_YEAR_ENDS.map((preset) => {
            const active = sameFinancialYearEnd(preset, financialYearEnd);
            const label = sameFinancialYearEnd(preset, UK_TAX_YEAR_END)
              ? t("company.financialYearUkTaxPreset")
              : formatFinancialYearEnd(preset);
            return (
              <Button
                key={`${preset.month}-${preset.day}`}
                type="button"
                size="xs"
                variant={active ? "secondary" : "ghost"}
                disabled={disabled}
                aria-pressed={active}
                onClick={() => onFinancialYearEndChange(preset)}
              >
                {label}
              </Button>
            );
          })}
        </div>

        <p className="text-caption text-muted-foreground">
          {t("company.financialYearCurrentPreview", {
            from: formatDate(currentFy.from),
            to: formatDate(currentFy.to),
          })}
        </p>
      </div>
    </div>
  );
}
