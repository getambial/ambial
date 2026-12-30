"use client";

import { Popover } from "@base-ui/react/popover";
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight, X } from "lucide-react";
import { useId, useState } from "react";
import { t } from "@/i18n";
import {
  type DateRange,
  dateRangePresets,
  isValidDateRange,
  periodQuarters,
} from "@/lib/date-range";
import {
  CALENDAR_YEAR_END,
  type FinancialYearEnd,
  financialYearContaining,
  financialYearForEndYear,
  isCalendarYearEnd,
} from "@/lib/financial-year";
import { formatDate } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Button } from "./button";
import { IconButton } from "./icon-button";
import { TextField } from "./text-field";

export type DateRangePickerProps = {
  value: DateRange;
  today: string;
  financialYearEnd?: FinancialYearEnd;
  onChange: (range: DateRange) => void;
};

export function DateRangePicker({
  value,
  today,
  financialYearEnd = CALENDAR_YEAR_END,
  onChange,
}: DateRangePickerProps) {
  const id = useId();
  const currentEndYear = financialYearContaining(today, financialYearEnd).endYear;
  const minEndYear = isCalendarYearEnd(financialYearEnd) ? 1 : 2;
  const [open, setOpen] = useState(false);
  const [endYear, setEndYear] = useState(currentEndYear);
  const [custom, setCustom] = useState(false);
  const [draft, setDraft] = useState(value);
  const valid = isValidDateRange(draft, today);
  const activeRange = t("controls.activeDateRange", {
    from: formatDate(value.from),
    to: formatDate(value.to),
  });
  const activeFy = financialYearForEndYear(endYear, financialYearEnd);

  function changeOpen(next: boolean) {
    if (next) {
      setDraft(value);
      const fromEndYear = /^\d{4}-\d{2}-\d{2}$/.test(value.from)
        ? financialYearContaining(value.from, financialYearEnd).endYear
        : currentEndYear;
      setEndYear(Math.min(fromEndYear || currentEndYear, currentEndYear));
      setCustom(false);
    }
    setOpen(next);
  }

  function select(range: DateRangePickerProps["value"]) {
    if (!isValidDateRange(range, today)) return;
    onChange(range);
    setOpen(false);
  }

  return (
    <Popover.Root open={open} onOpenChange={changeOpen}>
      <Popover.Trigger
        render={
          <Button
            size="sm"
            leadingIcon={<CalendarDays />}
            trailingIcon={<ChevronDown />}
            aria-label={t("controls.selectDateRange", { range: activeRange })}
          >
            {activeRange}
          </Button>
        }
      />
      <Popover.Portal>
        <Popover.Positioner align="end" sideOffset={8} collisionPadding={16} className="z-[70]">
          <Popover.Popup
            data-slot="date-range-picker"
            finalFocus
            className="max-h-[var(--available-height)] w-[min(500px,calc(100vw-32px))] overflow-y-auto rounded-lg border border-border bg-card text-body text-foreground shadow-overlay outline-none"
          >
            <div className="flex items-center justify-between border-b border-border px-3 py-2">
              <Popover.Title className="text-body font-medium">
                {t("controls.dateRange")}
              </Popover.Title>
              <Popover.Close
                render={
                  <IconButton label={t("controls.closeDateRangePicker")}>
                    <X />
                  </IconButton>
                }
              />
            </div>
            <div className="grid sm:grid-cols-[190px_1fr]">
              <div className="grid content-start gap-1 border-b border-border p-2 sm:border-r sm:border-b-0">
                {dateRangePresets(today, financialYearEnd).map((preset) => (
                  <Button
                    key={preset.label}
                    variant="ghost"
                    shape="rounded"
                    size="sm"
                    className="justify-start aria-pressed:bg-selection aria-pressed:text-foreground"
                    aria-pressed={value.from === preset.range.from && value.to === preset.range.to}
                    onClick={() => select(preset.range)}
                  >
                    {preset.label}
                  </Button>
                ))}
                <Button
                  variant="ghost"
                  shape="rounded"
                  size="sm"
                  className={cn("justify-start", custom && "bg-selection text-foreground")}
                  aria-expanded={custom}
                  aria-controls={`${id}-custom`}
                  onClick={() => setCustom(!custom)}
                >
                  {t("controls.customRange")}
                </Button>
                {custom ? (
                  <div id={`${id}-custom`} className="grid min-w-0 gap-3 px-1 pt-2 pb-1">
                    <TextField
                      id={`${id}-from`}
                      label={t("controls.from")}
                      type="date"
                      required
                      max={today}
                      value={draft.from}
                      onChange={(event) => setDraft({ ...draft, from: event.target.value })}
                    />
                    <TextField
                      id={`${id}-to`}
                      label={t("controls.to")}
                      type="date"
                      required
                      min={draft.from || undefined}
                      max={today}
                      value={draft.to}
                      onChange={(event) => setDraft({ ...draft, to: event.target.value })}
                    />
                    {!valid ? (
                      <p className="text-caption text-destructive" role="status">
                        {t("controls.invalidDateRange")}
                      </p>
                    ) : null}
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={!valid}
                      onClick={() => select(draft)}
                    >
                      {t("controls.apply")}
                    </Button>
                  </div>
                ) : null}
              </div>
              <div className="p-3">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <IconButton
                    label={t("controls.previousYear")}
                    disabled={endYear <= minEndYear}
                    onClick={() => setEndYear(endYear - 1)}
                  >
                    <ChevronLeft />
                  </IconButton>
                  <span className="font-medium" aria-live="polite" aria-atomic="true">
                    {activeFy.label}
                  </span>
                  <IconButton
                    label={t("controls.nextYear")}
                    disabled={endYear >= currentEndYear}
                    onClick={() => setEndYear(endYear + 1)}
                  >
                    <ChevronRight />
                  </IconButton>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {periodQuarters(endYear, today, financialYearEnd).map((quarter) => {
                    const active =
                      value.from === quarter.range.from && value.to === quarter.range.to;
                    return (
                      <Button
                        key={quarter.label}
                        shape="rounded"
                        size="sm"
                        disabled={quarter.disabled}
                        aria-label={t("controls.quarterDescription", {
                          quarter: quarter.label,
                          months: quarter.months,
                        })}
                        aria-pressed={active}
                        className={cn(
                          "min-h-16 justify-start text-left",
                          active && "border-foreground bg-selection text-foreground",
                        )}
                        onClick={() => select(quarter.range)}
                      >
                        <span className="grid gap-1">
                          <span>{quarter.label}</span>
                          <span className="text-caption font-normal text-muted-foreground">
                            {quarter.months}
                          </span>
                        </span>
                      </Button>
                    );
                  })}
                </div>
              </div>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
