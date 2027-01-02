"use client";

import { type BillingCustomer, type BillingParty, invoiceCurrency } from "@ambial/core/invoices";
import { parseMoney } from "@ambial/core/money";
import type { TaxRate } from "@ambial/core/tax";
import { Pause, Pencil, Play, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { MoneyAmount } from "@/components/money/money-amount";
import {
  Badge,
  Button,
  ButtonLink,
  Dialog,
  EmptyState,
  Feedback,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui";
import { t } from "@/i18n";
import { formatDate } from "@/lib/format";
import {
  isScheduleDue,
  type RecurringActionMode,
  type RecurringCadence,
  type RecurringInvoiceSchedule,
  type RecurringScheduleStatus,
} from "@/lib/recurring-invoices";
import type { InvoiceActions } from "./invoice-actions";
import { RecurringScheduleDialog } from "./recurring-schedule-dialog";

function cadenceLabel(cadence: RecurringCadence): string {
  if (cadence === "quarterly") return t("invoices.cadenceQuarterly");
  if (cadence === "yearly") return t("invoices.cadenceYearly");
  return t("invoices.cadenceMonthly");
}

function actionModeLabel(mode: RecurringActionMode): string {
  if (mode === "issue") return t("invoices.modeIssue");
  if (mode === "issue_and_email") return t("invoices.modeIssueAndEmail");
  return t("invoices.modeDraft");
}

function statusBadge(status: RecurringScheduleStatus) {
  if (status === "active") return <Badge tone="success">{t("invoices.scheduleActive")}</Badge>;
  if (status === "paused") return <Badge tone="warning">{t("invoices.schedulePaused")}</Badge>;
  return <Badge tone="neutral">{t("invoices.scheduleCompleted")}</Badge>;
}

export function RecurringInvoicesTab({
  companyId,
  companyName,
  schedules,
  customers,
  seller,
  vatRates,
  canWriteInvoices,
  emailConfigured,
  actions,
  createDialogOpen,
  onCreateDialogOpenChange,
  onSchedulesChange,
  onCustomerSaved,
}: {
  companyId: string;
  companyName: string;
  schedules: RecurringInvoiceSchedule[];
  customers: BillingCustomer[];
  seller: BillingParty;
  vatRates: readonly TaxRate[];
  canWriteInvoices: boolean;
  emailConfigured: boolean;
  actions: InvoiceActions;
  createDialogOpen: boolean;
  onCreateDialogOpenChange: (open: boolean) => void;
  onSchedulesChange: (next: RecurringInvoiceSchedule[]) => void;
  onCustomerSaved: (customer: BillingCustomer) => void;
}) {
  const router = useRouter();
  const today = new Date().toISOString().slice(0, 10);
  const dueCount = schedules.filter((item) => isScheduleDue(item, today)).length;
  const [editing, setEditing] = useState<RecurringInvoiceSchedule | null>(null);
  const [deleting, setDeleting] = useState<RecurringInvoiceSchedule | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [runningDue, setRunningDue] = useState(false);
  const [feedback, setFeedback] = useState<{
    tone: "success" | "warning" | "danger";
    text: string;
    invoiceId?: string;
  } | null>(null);

  const invoiceBase = `/app/companies/${companyId}/invoices`;

  function upsertSchedule(next: RecurringInvoiceSchedule) {
    const exists = schedules.some((item) => item.id === next.id);
    onSchedulesChange(
      exists ? schedules.map((item) => (item.id === next.id ? next : item)) : [next, ...schedules],
    );
  }

  async function handleToggleStatus(schedule: RecurringInvoiceSchedule) {
    if (!actions.setRecurringStatus || busyId) return;
    const nextStatus = schedule.status === "paused" ? "active" : "paused";
    setBusyId(schedule.id);
    setFeedback(null);
    try {
      const result = await actions.setRecurringStatus(schedule.id, nextStatus);
      if ("error" in result) {
        setFeedback({ tone: "danger", text: result.error });
        return;
      }
      upsertSchedule(result.data);
      setFeedback({
        tone: "success",
        text:
          nextStatus === "paused" ? t("invoices.recurringPaused") : t("invoices.recurringResumed"),
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleRunOne(schedule: RecurringInvoiceSchedule) {
    if (!actions.runRecurring || busyId) return;
    setBusyId(schedule.id);
    setFeedback(null);
    try {
      const result = await actions.runRecurring(schedule.id);
      if ("error" in result) {
        setFeedback({ tone: "danger", text: result.error });
        router.refresh();
        return;
      }
      const { schedule: updated, invoiceId, invoiceNumber, status, emailError } = result.data;
      upsertSchedule(updated);
      if (emailError && invoiceNumber) {
        setFeedback({
          tone: "warning",
          text: t("invoices.recurringIssuedEmailFailed", {
            number: invoiceNumber,
            error: emailError,
          }),
          invoiceId,
        });
      } else if (status === "emailed" && invoiceNumber) {
        setFeedback({
          tone: "success",
          text: t("invoices.recurringEmailedGenerated", {
            number: invoiceNumber,
            name: schedule.name,
          }),
          invoiceId,
        });
      } else if (status === "issued" && invoiceNumber) {
        setFeedback({
          tone: "success",
          text: t("invoices.recurringIssuedGenerated", {
            number: invoiceNumber,
            name: schedule.name,
          }),
          invoiceId,
        });
      } else {
        setFeedback({
          tone: "success",
          text: t("invoices.recurringDraftGenerated", { name: schedule.name }),
          invoiceId,
        });
      }
      router.refresh();
    } finally {
      setBusyId(null);
    }
  }

  async function handleRunDue() {
    if (!actions.runDueRecurring || runningDue) return;
    setRunningDue(true);
    setFeedback(null);
    try {
      const result = await actions.runDueRecurring();
      if ("error" in result) {
        setFeedback({ tone: "danger", text: result.error });
        return;
      }
      onSchedulesChange(result.data.schedules);
      setFeedback({
        tone: result.data.failed > 0 || result.data.emailFailed > 0 ? "warning" : "success",
        text: t("invoices.runDueSummary", {
          processed: result.data.processed,
          drafts: result.data.createdDrafts,
          issued: result.data.issued,
          emailed: result.data.emailed,
          failed: result.data.failed,
        }),
      });
      router.refresh();
    } finally {
      setRunningDue(false);
    }
  }

  async function handleDelete(schedule: RecurringInvoiceSchedule) {
    if (!actions.deleteRecurring || busyId) return;
    setBusyId(schedule.id);
    setFeedback(null);
    try {
      const result = await actions.deleteRecurring(schedule.id);
      if ("error" in result) {
        setFeedback({ tone: "danger", text: result.error });
        return;
      }
      onSchedulesChange(schedules.filter((item) => item.id !== schedule.id));
      setDeleting(null);
      setFeedback({ tone: "success", text: t("invoices.recurringDeleted") });
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="grid gap-4">
      {feedback ? (
        <Feedback tone={feedback.tone} title={feedback.text}>
          {feedback.invoiceId ? (
            <ButtonLink
              href={`${invoiceBase}?invoice=${feedback.invoiceId}`}
              size="xs"
              variant="secondary"
              className="mt-2"
            >
              {t("invoices.viewGeneratedInvoice")}
            </ButtonLink>
          ) : null}
        </Feedback>
      ) : null}

      {dueCount > 0 && canWriteInvoices && actions.runDueRecurring ? (
        <Feedback tone="info" title={t("invoices.recurringDueBannerTitle", { count: dueCount })}>
          <p>{t("invoices.recurringDueBannerBody")}</p>
          <Button
            size="sm"
            variant="primary"
            leadingIcon={<RefreshCw />}
            loading={runningDue}
            disabled={runningDue || Boolean(busyId)}
            className="mt-3"
            onClick={() => void handleRunDue()}
          >
            {runningDue ? t("invoices.runningDue") : t("invoices.runDueNow")}
          </Button>
        </Feedback>
      ) : null}

      {schedules.length > 0 ? (
        <div className="rounded-lg border border-border">
          <Table aria-label={t("invoices.recurringInvoices")}>
            <TableHeader>
              <TableRow>
                <TableHead>{t("invoices.scheduleName")}</TableHead>
                <TableHead className="max-md:hidden">{t("invoices.cadence")}</TableHead>
                <TableHead>{t("invoices.nextDate")}</TableHead>
                <TableHead align="end">{t("invoices.amount")}</TableHead>
                <TableHead>{t("invoices.status")}</TableHead>
                {canWriteInvoices ? <TableHead align="end" /> : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {schedules.map((schedule) => {
                const currency = invoiceCurrency(schedule.templateTerms);
                const due = isScheduleDue(schedule, today);
                const rowBusy = busyId === schedule.id;
                return (
                  <TableRow key={schedule.id}>
                    <TableCell>
                      <p className="m-0 font-medium text-foreground">{schedule.name}</p>
                      <p className="m-0 text-caption text-muted-foreground">
                        {schedule.templateTerms.customer} · {schedule.templateTerms.description}
                      </p>
                      {schedule.lastError ? (
                        <p className="m-0 mt-1 text-caption text-destructive">
                          {schedule.lastError}
                        </p>
                      ) : null}
                    </TableCell>
                    <TableCell className="max-md:hidden">
                      <p className="m-0 text-body text-foreground">
                        {cadenceLabel(schedule.cadence)}
                      </p>
                      <p className="m-0 text-caption text-muted-foreground">
                        {actionModeLabel(schedule.actionMode)}
                      </p>
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      {schedule.nextRunDate ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span>{formatDate(schedule.nextRunDate)}</span>
                          {due ? <Badge tone="accent">{t("invoices.dueNow")}</Badge> : null}
                        </div>
                      ) : (
                        <span className="text-muted-foreground">-</span>
                      )}
                    </TableCell>
                    <TableCell align="end">
                      <MoneyAmount value={parseMoney(schedule.templateTerms.amount, currency)} />
                    </TableCell>
                    <TableCell>{statusBadge(schedule.status)}</TableCell>
                    {canWriteInvoices ? (
                      <TableCell align="end">
                        <div className="flex flex-wrap justify-end gap-1">
                          {schedule.status === "active" && actions.runRecurring ? (
                            <Button
                              size="xs"
                              variant={due ? "primary" : "secondary"}
                              loading={rowBusy}
                              disabled={Boolean(busyId) || runningDue}
                              onClick={() => void handleRunOne(schedule)}
                            >
                              {t("invoices.generateNext")}
                            </Button>
                          ) : null}
                          {schedule.status !== "completed" && actions.setRecurringStatus ? (
                            <Button
                              size="xs"
                              variant="ghost"
                              leadingIcon={schedule.status === "paused" ? <Play /> : <Pause />}
                              disabled={Boolean(busyId) || runningDue}
                              onClick={() => void handleToggleStatus(schedule)}
                            >
                              {schedule.status === "paused"
                                ? t("invoices.resumeSchedule")
                                : t("invoices.pauseSchedule")}
                            </Button>
                          ) : null}
                          {actions.updateRecurring ? (
                            <Button
                              size="xs"
                              variant="ghost"
                              leadingIcon={<Pencil />}
                              disabled={Boolean(busyId) || runningDue}
                              onClick={() => setEditing(schedule)}
                            >
                              {t("invoices.editSchedule")}
                            </Button>
                          ) : null}
                          {actions.deleteRecurring ? (
                            <Button
                              size="xs"
                              variant="ghost"
                              leadingIcon={<Trash2 />}
                              className="text-destructive hover:text-destructive"
                              disabled={Boolean(busyId) || runningDue}
                              onClick={() => setDeleting(schedule)}
                            >
                              {t("invoices.deleteSchedule")}
                            </Button>
                          ) : null}
                        </div>
                      </TableCell>
                    ) : null}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      ) : (
        <EmptyState
          className="rounded-lg border border-border"
          icon={<RefreshCw />}
          title={t("invoices.noRecurringYet")}
          description={t("invoices.emptyRecurringHelp")}
          action={
            canWriteInvoices && actions.createRecurring ? (
              <Button
                variant="primary"
                leadingIcon={<Plus />}
                onClick={() => onCreateDialogOpenChange(true)}
              >
                {t("invoices.newRecurringInvoice")}
              </Button>
            ) : undefined
          }
        />
      )}

      {createDialogOpen && actions.createRecurring ? (
        <RecurringScheduleDialog
          companyName={companyName}
          existing={null}
          customers={customers}
          seller={seller}
          vatRates={vatRates}
          emailConfigured={emailConfigured}
          onSaveCustomer={actions.saveCustomer}
          onCustomerSaved={onCustomerSaved}
          onSubmit={actions.createRecurring}
          onSaved={(created) => {
            upsertSchedule(created);
            setFeedback({ tone: "success", text: t("invoices.recurringCreated") });
          }}
          onClose={() => onCreateDialogOpenChange(false)}
        />
      ) : null}

      {editing && actions.updateRecurring ? (
        <RecurringScheduleDialog
          key={editing.id}
          companyName={companyName}
          existing={editing}
          customers={customers}
          seller={seller}
          vatRates={vatRates}
          emailConfigured={emailConfigured}
          onSaveCustomer={actions.saveCustomer}
          onCustomerSaved={onCustomerSaved}
          onSubmit={actions.updateRecurring.bind(null, editing.id)}
          onSaved={(updated) => {
            upsertSchedule(updated);
            setFeedback({ tone: "success", text: t("invoices.recurringUpdated") });
          }}
          onClose={() => setEditing(null)}
        />
      ) : null}

      {deleting && actions.deleteRecurring ? (
        <Dialog
          eyebrow={companyName}
          title={t("invoices.deleteScheduleTitle")}
          onClose={() => {
            if (!busyId) setDeleting(null);
          }}
        >
          <div className="grid gap-5 p-6">
            <p className="text-body text-muted-foreground">
              {t("invoices.deleteScheduleHelp", { name: deleting.name })}
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                variant="secondary"
                disabled={Boolean(busyId)}
                onClick={() => setDeleting(null)}
              >
                {t("invoices.cancel")}
              </Button>
              <Button
                variant="danger"
                loading={busyId === deleting.id}
                disabled={Boolean(busyId)}
                onClick={() => void handleDelete(deleting)}
              >
                {t("invoices.deleteSchedule")}
              </Button>
            </div>
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}
