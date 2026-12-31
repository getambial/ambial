"use client";

import { Lock, LockOpen } from "lucide-react";
import Link from "next/link";
import { useEffect, useId, useState } from "react";
import {
  loadPeriodLockReadinessAction,
  updatePeriodLockAction,
} from "@/app/app/companies/[companyId]/settings/period-lock-actions";
import { Button, Dialog, Feedback, Textarea } from "@/components/ui";
import { useCompany, useShell } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import { isFeatureAccessible } from "@/lib/company-capabilities";
import { CALENDAR_YEAR_END, financialYearContaining } from "@/lib/financial-year";
import { formatDate } from "@/lib/format";
import {
  isReopeningLock,
  MAX_LOCK_REASON_LENGTH,
  type PeriodLockReadiness,
  type PeriodLockSummary,
} from "@/lib/period-locks";

type ReadinessState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; data: PeriodLockReadiness }
  | { status: "error" };

export function LockPeriodDialog({
  currentLockDate,
  targetLockDate,
  onClose,
  onUpdated,
}: {
  currentLockDate: string | null;
  targetLockDate: string | null;
  onClose: () => void;
  onUpdated: (summary: PeriodLockSummary) => void;
}) {
  const { companyId, companyName, path } = useCompany();
  const { company, capabilities } = useShell();
  const canViewVatReturn = isFeatureAccessible(capabilities.vat.report);
  const reasonId = useId();
  const today = new Date().toISOString().slice(0, 10);
  const vatReturnHref = (() => {
    if (!targetLockDate) return path("/reports/vat-return");
    const clampedTo = targetLockDate <= today ? targetLockDate : today;
    const effective = company.vatSettings?.effectiveFrom;
    const fyStart = financialYearContaining(
      clampedTo,
      company.financialYearEnd ?? CALENDAR_YEAR_END,
    ).from;
    const from = effective && effective <= clampedTo ? effective : fyStart;
    return path(
      `/reports/vat-return?from=${encodeURIComponent(from)}&to=${encodeURIComponent(clampedTo)}`,
    );
  })();
  const reopening = isReopeningLock(currentLockDate, targetLockDate);
  const unlocking = targetLockDate === null;
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [readiness, setReadiness] = useState<ReadinessState>(
    !reopening && targetLockDate ? { status: "loading" } : { status: "idle" },
  );

  useEffect(() => {
    if (reopening || !targetLockDate) {
      setReadiness({ status: "idle" });
      return;
    }
    let cancelled = false;
    setReadiness({ status: "loading" });
    void loadPeriodLockReadinessAction(companyId, targetLockDate).then((result) => {
      if (cancelled) return;
      if ("error" in result) setReadiness({ status: "error" });
      else setReadiness({ status: "ready", data: result.data });
    });
    return () => {
      cancelled = true;
    };
  }, [companyId, reopening, targetLockDate]);

  const title = unlocking
    ? t("company.lockDateDialogUnlockTitle")
    : reopening
      ? t("company.lockDateDialogReopenTitle", { date: formatDate(targetLockDate) })
      : t("company.lockDateDialogLockTitle", { date: formatDate(targetLockDate) });

  const intro = unlocking
    ? t("company.lockDateDialogUnlockIntro", { previous: formatDate(currentLockDate ?? "") })
    : reopening
      ? t("company.lockDateDialogReopenIntro", {
          previous: formatDate(currentLockDate ?? ""),
          date: formatDate(targetLockDate),
        })
      : t("company.lockDateDialogLockIntro", { date: formatDate(targetLockDate) });

  const confirmLabel = unlocking
    ? t("company.lockDateConfirmUnlock")
    : reopening
      ? t("company.lockDateConfirmReopen")
      : t("company.lockDateConfirmLock", { date: formatDate(targetLockDate) });

  async function submit() {
    if (pending) return;
    if (reopening && !reason.trim()) return;
    setPending(true);
    setError("");
    try {
      const result = await updatePeriodLockAction(companyId, {
        lockDate: targetLockDate,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      });
      if ("error" in result) {
        setError(result.error);
      } else {
        onUpdated(result.data);
      }
    } catch {
      setError(t("company.lockDateUpdateFailed"));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog
      eyebrow={companyName}
      title={title}
      onClose={() => {
        if (!pending) onClose();
      }}
    >
      <div className="grid gap-5 p-6">
        <p className="text-body text-muted-foreground">{intro}</p>

        {!reopening && targetLockDate ? (
          readiness.status === "loading" ? (
            <p className="text-caption text-muted-foreground">
              {t("company.lockDateCheckingReadiness")}
            </p>
          ) : readiness.status === "error" ? (
            <Feedback tone="info" title={t("company.lockDateReadinessFailed")} />
          ) : readiness.status === "ready" ? (
            readiness.data.totalWarnings === 0 ? (
              <Feedback tone="success" title={t("company.lockDateReadinessCleanTitle")}>
                <p>
                  {t("company.lockDateReadinessCleanBody", { date: formatDate(targetLockDate) })}
                </p>
              </Feedback>
            ) : (
              <Feedback
                tone="warning"
                title={t("company.lockDateReadinessWarnTitle", {
                  count: readiness.data.totalWarnings,
                  date: formatDate(targetLockDate),
                })}
              >
                <p className="mb-2">{t("company.lockDateReadinessWarnBody")}</p>
                <ul className="m-0 grid list-none gap-1 p-0 text-caption">
                  {readiness.data.pendingBankTransactions > 0 ? (
                    <li>
                      <Link
                        href={path("/transactions?view=review")}
                        className="font-medium underline"
                        onClick={onClose}
                      >
                        {t("company.lockDateReadinessPendingBank", {
                          count: readiness.data.pendingBankTransactions,
                        })}
                      </Link>
                    </li>
                  ) : null}
                  {readiness.data.draftInvoices > 0 ? (
                    <li>
                      <Link
                        href={path("/invoices")}
                        className="font-medium underline"
                        onClick={onClose}
                      >
                        {t("company.lockDateReadinessDraftInvoices", {
                          count: readiness.data.draftInvoices,
                        })}
                      </Link>
                    </li>
                  ) : null}
                  {readiness.data.unratedVatItems > 0 ? (
                    <li>
                      {canViewVatReturn ? (
                        <Link
                          href={vatReturnHref}
                          className="font-medium underline"
                          onClick={onClose}
                        >
                          {t("company.lockDateReadinessUnratedVat", {
                            count: readiness.data.unratedVatItems,
                          })}
                        </Link>
                      ) : (
                        <span>
                          {t("company.lockDateReadinessUnratedVat", {
                            count: readiness.data.unratedVatItems,
                          })}
                        </span>
                      )}
                    </li>
                  ) : null}
                </ul>
              </Feedback>
            )
          ) : null
        ) : null}

        <div className="grid gap-1.5">
          <label htmlFor={reasonId} className="text-body font-medium">
            {reopening ? t("company.lockDateReasonRequired") : t("company.lockDateNoteOptional")}
          </label>
          <Textarea
            id={reasonId}
            required={reopening}
            maxLength={MAX_LOCK_REASON_LENGTH}
            placeholder={
              reopening
                ? t("company.lockDateReasonPlaceholder")
                : t("company.lockDateNotePlaceholder")
            }
            value={reason}
            disabled={pending}
            onChange={(event) => {
              setReason(event.currentTarget.value);
              setError("");
            }}
          />
        </div>

        {error ? <Feedback tone="danger" title={error} /> : null}

        <div className="flex flex-wrap justify-end gap-2">
          <Button onClick={onClose} disabled={pending}>
            {t("company.cancel")}
          </Button>
          <Button
            variant={reopening ? "secondary" : "primary"}
            leadingIcon={reopening ? <LockOpen /> : <Lock />}
            loading={pending}
            disabled={(reopening && !reason.trim()) || readiness.status === "loading"}
            onClick={() => void submit()}
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
