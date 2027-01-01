"use client";

import { ChevronDown, Lock, LockOpen } from "lucide-react";
import { useRouter } from "next/navigation";
import { useId, useState } from "react";
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  CardTitle,
  Feedback,
  Input,
} from "@/components/ui";
import { useOptionalShell } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import { hasCompanyPermission } from "@/lib/company-capabilities";
import {
  CALENDAR_YEAR_END,
  endOfLastFinancialQuarter,
  endOfLastFinancialYear,
} from "@/lib/financial-year";
import { formatDate } from "@/lib/format";
import type { PeriodLockEvent, PeriodLockSummary } from "@/lib/period-locks";
import { LockPeriodDialog } from "./lock-period-dialog";

function endOfLastMonth(todayIso: string): string {
  const [year, month] = todayIso.split("-").map(Number);
  const date = new Date(Date.UTC(year ?? 2026, (month ?? 1) - 1, 0));
  return date.toISOString().slice(0, 10);
}

function formatHistoryEntry(event: PeriodLockEvent): string {
  if (event.newLockDate === null) {
    return t("company.lockDateHistoryUnlocked", {
      previous: formatDate(event.previousLockDate ?? ""),
    });
  }
  if (event.previousLockDate === null) {
    return t("company.lockDateHistoryLocked", { date: formatDate(event.newLockDate) });
  }
  return t("company.lockDateHistoryMoved", {
    previous: formatDate(event.previousLockDate),
    date: formatDate(event.newLockDate),
  });
}

export function LockDateSettings({ initial }: { initial: PeriodLockSummary }) {
  const router = useRouter();
  const shell = useOptionalShell();
  const canManageLock = shell
    ? hasCompanyPermission(shell.capabilities.role, "periodLock.manage")
    : true;
  const dateId = useId();
  const today = new Date().toISOString().slice(0, 10);
  const fye = shell?.company.financialYearEnd ?? CALENDAR_YEAR_END;
  const lastMonthEnd = endOfLastMonth(today);
  const lastQuarterEnd = endOfLastFinancialQuarter(today, fye);
  const lastYearEnd = endOfLastFinancialYear(today, fye);

  const [summary, setSummary] = useState<PeriodLockSummary>(initial);
  const [draftDate, setDraftDate] = useState(initial.lockDate ?? lastMonthEnd);
  const [dialogTarget, setDialogTarget] = useState<{ lockDate: string | null } | null>(null);
  const [notice, setNotice] = useState("");

  const unchanged = draftDate === (summary.lockDate ?? "");

  return (
    <section id="lock-date" className="mt-6 scroll-mt-20">
      <Card>
        <CardHeader className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>{t("company.lockDateTitle")}</CardTitle>
          <Badge tone={summary.lockDate ? "accent" : "neutral"}>
            {summary.lockDate ? <Lock className="size-3.5" aria-hidden="true" /> : null}
            {summary.lockDate
              ? t("company.lockDateStatusLocked", { date: formatDate(summary.lockDate) })
              : t("company.lockDateStatusUnlocked")}
          </Badge>
        </CardHeader>
        <CardBody className="grid gap-4">
          <p className="text-body text-muted-foreground">{t("company.lockDateHelp")}</p>

          {notice ? <Feedback tone="success" title={notice} /> : null}

          {canManageLock ? (
            <>
              <div className="flex flex-wrap items-end gap-3">
                <div className="grid gap-1.5">
                  <label htmlFor={dateId} className="text-body font-medium">
                    {t("company.lockDateLabel")}
                  </label>
                  <Input
                    id={dateId}
                    type="date"
                    value={draftDate}
                    onChange={(event) => {
                      setDraftDate(event.currentTarget.value);
                      setNotice("");
                    }}
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="primary"
                    size="sm"
                    leadingIcon={<Lock />}
                    disabled={!draftDate || unchanged}
                    onClick={() => setDialogTarget({ lockDate: draftDate })}
                  >
                    {summary.lockDate
                      ? t("company.lockDateUpdateAction")
                      : t("company.lockDateSetAction")}
                  </Button>
                  {summary.lockDate ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      leadingIcon={<LockOpen />}
                      onClick={() => setDialogTarget({ lockDate: null })}
                    >
                      {t("company.lockDateUnlockAction")}
                    </Button>
                  ) : null}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setDraftDate(lastMonthEnd);
                    setNotice("");
                  }}
                >
                  {t("company.lockDateEndOfLastMonth")} ({formatDate(lastMonthEnd)})
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setDraftDate(lastQuarterEnd);
                    setNotice("");
                  }}
                >
                  {t("company.lockDateEndOfLastQuarter")} ({formatDate(lastQuarterEnd)})
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setDraftDate(lastYearEnd);
                    setNotice("");
                  }}
                >
                  {t("company.lockDateEndOfLastYear")} ({formatDate(lastYearEnd)})
                </Button>
              </div>
            </>
          ) : (
            <p className="text-caption text-muted-foreground">
              {t("company.lockDateReadOnlyNotice")}
            </p>
          )}

          {summary.history.length > 0 ? (
            <details className="group border-t border-border pt-3">
              <summary className="flex cursor-pointer list-none items-center gap-1.5 text-caption font-medium text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
                <ChevronDown
                  className="size-4 transition-transform group-open:rotate-180"
                  aria-hidden="true"
                />
                {t("company.lockDateHistoryToggle", { count: summary.history.length })}
              </summary>
              <ul className="m-0 mt-3 grid list-none gap-2.5 p-0">
                {summary.history.map((event) => (
                  <li
                    key={event.id}
                    className="rounded-md border border-border bg-subtle/50 px-3 py-2 text-caption"
                  >
                    <p className="font-medium text-foreground">{formatHistoryEntry(event)}</p>
                    {event.reason ? (
                      <p className="mt-0.5 text-muted-foreground">{event.reason}</p>
                    ) : null}
                    <p className="mt-0.5 text-muted-foreground">
                      {t("company.lockDateHistoryMeta", {
                        date: formatDate(event.changedAt.slice(0, 10)),
                        name: event.changedByName,
                      })}
                    </p>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </CardBody>
      </Card>

      {canManageLock && dialogTarget ? (
        <LockPeriodDialog
          currentLockDate={summary.lockDate}
          targetLockDate={dialogTarget.lockDate}
          onClose={() => setDialogTarget(null)}
          onUpdated={(next) => {
            setSummary(next);
            setDraftDate(next.lockDate ?? lastMonthEnd);
            setDialogTarget(null);
            setNotice(
              next.lockDate
                ? t("company.lockDateLockedSuccess", { date: formatDate(next.lockDate) })
                : t("company.lockDateUnlockedSuccess"),
            );
            router.refresh();
          }}
        />
      ) : null}
    </section>
  );
}
