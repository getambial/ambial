import "server-only";

import { randomBytes, randomUUID } from "node:crypto";
import {
  type BillingParty,
  type InvoiceTerms,
  issueInvoice,
  validateInvoiceForIssue,
  validateInvoiceTerms,
} from "@ambial/core/invoices";
import type { Pool, PoolClient } from "pg";
import { t } from "@/i18n/server";
import { validateSellerLogo } from "@/lib/company-logo";
import { invoiceValidationMessage } from "@/lib/invoice-validation-message";
import {
  addCalendarDays,
  computeNextRun,
  isValidIsoDate,
  MAX_RECURRING_NAME_LENGTH,
  RECURRING_ACTION_MODES,
  RECURRING_CADENCES,
  type RecurringActionMode,
  type RecurringCadence,
  type RecurringInvoiceRun,
  type RecurringInvoiceSchedule,
  type RecurringRunStatus,
  type RecurringScheduleInput,
  type RecurringScheduleStatus,
} from "@/lib/recurring-invoices";
import { companyReadOnly, companyWrite } from "@/server/company-transaction";
import { normalizeEmailAddress } from "@/server/email/config";
import {
  InvoiceEmailError,
  invoiceEmailDeliveryStore,
  type SendInvoiceDocumentOptions,
} from "@/server/email/delivery-store";
import { normalizeEmailNote } from "@/server/email/invoice-templates";
import {
  assertCompanyInvoiceTaxRates,
  InvoiceStoreError,
  invoiceMonetaryColumns,
  readCompanyVatContext,
} from "@/server/invoice-store";
import { assertDatesAfterLock, readCompanyLockDate } from "@/server/period-locks/store";
import { StoreError } from "@/server/store-error";

export class RecurringInvoiceError extends StoreError {}

type ScheduleRow = {
  id: string;
  company_id: string;
  name: string;
  status: RecurringScheduleStatus;
  cadence: RecurringCadence;
  action_mode: RecurringActionMode;
  anchor_date: string;
  end_date: string | null;
  anchor_base_index: number;
  next_occurrence_index: number;
  next_run_date: string | null;
  payment_terms_days: number;
  recipient_email: string | null;
  email_note: string | null;
  template_terms: InvoiceTerms;
  last_run_at: Date | null;
  last_error: string | null;
  created_by: string;
  authorized_by: string;
  created_at: Date;
  updated_at: Date;
};

type RunRow = {
  id: string;
  schedule_id: string;
  occurrence_index: number;
  scheduled_date: string;
  invoice_id: string | null;
  invoice_number: string | null;
  status: RecurringRunStatus;
  error_message: string | null;
  triggered_by_name: string;
  ran_at: Date;
};

const SCHEDULE_COLUMNS = `id, company_id, name, status, cadence, action_mode,
  anchor_date::text, end_date::text, anchor_base_index, next_occurrence_index,
  next_run_date::text, payment_terms_days, recipient_email, email_note,
  template_terms, last_run_at, last_error, created_by, authorized_by, created_at, updated_at`;

function toSchedule(row: ScheduleRow): RecurringInvoiceSchedule {
  return {
    id: row.id,
    companyId: row.company_id,
    name: row.name,
    status: row.status,
    cadence: row.cadence,
    actionMode: row.action_mode,
    anchorDate: row.anchor_date,
    endDate: row.end_date,
    nextOccurrenceIndex: row.next_occurrence_index,
    nextRunDate: row.next_run_date,
    paymentTermsDays: row.payment_terms_days,
    recipientEmail: row.recipient_email,
    emailNote: row.email_note,
    templateTerms: row.template_terms,
    lastRunAt: row.last_run_at ? row.last_run_at.toISOString() : null,
    lastError: row.last_error,
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function toRun(row: RunRow): RecurringInvoiceRun {
  return {
    id: row.id,
    scheduleId: row.schedule_id,
    occurrenceIndex: row.occurrence_index,
    scheduledDate: row.scheduled_date,
    invoiceId: row.invoice_id,
    invoiceNumber: row.invoice_number,
    status: row.status,
    errorMessage: row.error_message,
    triggeredByName: row.triggered_by_name,
    ranAt: row.ran_at.toISOString(),
  };
}

function validatedInvoice<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    throw new RecurringInvoiceError(
      "validation",
      invoiceValidationMessage(error, t("server.invoiceDetailsInvalid")),
    );
  }
}

async function readCompanySeller(
  client: Pick<PoolClient, "query">,
  companyId: string,
): Promise<BillingParty | null> {
  const result = await client.query<{ details: BillingParty }>(
    "SELECT details FROM company_billing WHERE company_id = $1",
    [companyId],
  );
  return result.rows[0]?.details ?? null;
}

type NormalizedScheduleInput = {
  name: string;
  cadence: RecurringCadence;
  actionMode: RecurringActionMode;
  anchorDate: string;
  endDate: string | null;
  paymentTermsDays: number;
  recipientEmail: string | null;
  emailNote: string | null;
  templateTerms: InvoiceTerms;
};

function normalizeScheduleInput(raw: RecurringScheduleInput): NormalizedScheduleInput {
  if (!raw || typeof raw !== "object") {
    throw new RecurringInvoiceError("validation", "Enter valid recurring schedule details.");
  }
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name || name.length > MAX_RECURRING_NAME_LENGTH) {
    throw new RecurringInvoiceError(
      "validation",
      `Enter a schedule name of ${MAX_RECURRING_NAME_LENGTH} characters or fewer.`,
    );
  }
  if (!RECURRING_CADENCES.includes(raw.cadence)) {
    throw new RecurringInvoiceError("validation", "Choose a valid recurring cadence.");
  }
  if (!RECURRING_ACTION_MODES.includes(raw.actionMode)) {
    throw new RecurringInvoiceError("validation", "Choose a valid recurring invoice action.");
  }
  if (typeof raw.anchorDate !== "string" || !isValidIsoDate(raw.anchorDate)) {
    throw new RecurringInvoiceError("validation", "Enter a valid start date.");
  }
  let endDate: string | null = null;
  if (raw.endDate !== undefined && raw.endDate !== null && raw.endDate !== "") {
    if (typeof raw.endDate !== "string" || !isValidIsoDate(raw.endDate)) {
      throw new RecurringInvoiceError("validation", "Enter a valid end date.");
    }
    if (raw.endDate < raw.anchorDate) {
      throw new RecurringInvoiceError("validation", "End date must be on or after the start date.");
    }
    endDate = raw.endDate;
  }
  if (
    typeof raw.paymentTermsDays !== "number" ||
    !Number.isInteger(raw.paymentTermsDays) ||
    raw.paymentTermsDays < 0 ||
    raw.paymentTermsDays > 365
  ) {
    throw new RecurringInvoiceError("validation", "Enter payment terms from 0 to 365 days.");
  }

  let recipientEmail: string | null = null;
  if (
    raw.recipientEmail !== undefined &&
    raw.recipientEmail !== null &&
    raw.recipientEmail !== ""
  ) {
    if (typeof raw.recipientEmail !== "string") {
      throw new RecurringInvoiceError("validation", "Enter a valid recipient email address.");
    }
    const normalized = normalizeEmailAddress(raw.recipientEmail);
    if (!normalized) {
      throw new RecurringInvoiceError("validation", "Enter a valid recipient email address.");
    }
    recipientEmail = normalized;
  }
  if (raw.actionMode === "issue_and_email" && !recipientEmail) {
    throw new RecurringInvoiceError(
      "validation",
      "Enter a recipient email address for automatic emailing.",
    );
  }

  let emailNote: string | null = null;
  if (raw.emailNote !== undefined && raw.emailNote !== null && raw.emailNote !== "") {
    if (typeof raw.emailNote !== "string") {
      throw new RecurringInvoiceError("validation", "Personal note must be text.");
    }
    try {
      emailNote = normalizeEmailNote(raw.emailNote);
    } catch (error) {
      throw new RecurringInvoiceError(
        "validation",
        error instanceof Error ? error.message : "Personal note is too long.",
      );
    }
  }

  if (!raw.templateTerms || typeof raw.templateTerms !== "object") {
    throw new RecurringInvoiceError("validation", "Enter valid invoice template details.");
  }

  const issueDate = raw.anchorDate;
  const dueDate = addCalendarDays(issueDate, raw.paymentTermsDays);
  const templateTerms = validatedInvoice(() => {
    validateSellerLogo(raw.templateTerms.seller);
    return validateInvoiceTerms({
      ...raw.templateTerms,
      issueDate,
      dueDate,
    });
  });

  return {
    name,
    cadence: raw.cadence,
    actionMode: raw.actionMode,
    anchorDate: raw.anchorDate,
    endDate,
    paymentTermsDays: raw.paymentTermsDays,
    recipientEmail,
    emailNote,
    templateTerms,
  };
}

function todayUtcDate(): string {
  return new Date().toISOString().slice(0, 10);
}

export type RunScheduleResult =
  | { skipped: true; schedule: RecurringInvoiceSchedule }
  | {
      skipped: false;
      schedule: RecurringInvoiceSchedule;
      run: RecurringInvoiceRun;
      invoiceId: string;
      invoiceNumber: string | null;
      emailError?: string;
    };

export type RunDueSchedulesSummary = {
  processed: number;
  createdDrafts: number;
  issued: number;
  emailed: number;
  emailFailed: number;
  failed: number;
  results: Array<{
    scheduleId: string;
    scheduleName: string;
    status: "created_draft" | "issued" | "emailed" | "failed";
    invoiceId?: string;
    invoiceNumber?: string | null;
    error?: string;
  }>;
};

export function recurringInvoiceStore(database: Pool) {
  const unavailable = () => new RecurringInvoiceError("not-found", t("server.companyUnavailable"));
  const forbidden = () =>
    new RecurringInvoiceError("validation", t("server.insufficientPermission"));
  const write = companyWrite(database, unavailable, forbidden);
  const readOnly = companyReadOnly(database, unavailable);
  const emailStore = invoiceEmailDeliveryStore(database);

  async function recordScheduleError(companyId: string, scheduleId: string, message: string) {
    await database.query(
      `UPDATE recurring_invoice_schedule
       SET last_error = $3, updated_at = CURRENT_TIMESTAMP
       WHERE company_id = $1 AND id = $2`,
      [companyId, scheduleId, message.slice(0, 1000)],
    );
  }

  async function pauseScheduleWithError(companyId: string, scheduleId: string, message: string) {
    await database.query(
      `UPDATE recurring_invoice_schedule
       SET status = CASE WHEN status = 'active' THEN 'paused' ELSE status END,
           last_error = $3,
           updated_at = CURRENT_TIMESTAMP
       WHERE company_id = $1 AND id = $2`,
      [companyId, scheduleId, message.slice(0, 1000)],
    );
  }

  async function runSchedule(
    userId: string,
    companyId: string,
    scheduleId: string,
    options?: {
      onlyWhenDue?: boolean;
      asOfDate?: string;
      emailOptions?: SendInvoiceDocumentOptions;
    },
  ): Promise<RunScheduleResult> {
    if (typeof scheduleId !== "string" || !scheduleId.trim()) {
      throw new RecurringInvoiceError("validation", "Recurring schedule not found.");
    }
    const asOfDate = options?.asOfDate ?? todayUtcDate();
    if (!isValidIsoDate(asOfDate)) {
      throw new RecurringInvoiceError("validation", "Enter a valid run date.");
    }
    const onlyWhenDue = options?.onlyWhenDue ?? false;
    let authorized = false;
    let recordErrorOnFailure = false;

    let phase1:
      | { skipped: true; schedule: RecurringInvoiceSchedule }
      | {
          skipped: false;
          schedule: RecurringInvoiceSchedule;
          run: RecurringInvoiceRun;
          invoiceId: string;
          invoiceNumber: string | null;
          shouldEmail: boolean;
          recipientEmail: string | null;
          emailNote: string | null;
        };

    try {
      phase1 = await write(userId, companyId, "invoices.write", async (client, role) => {
        authorized = true;
        const lockDate = await readCompanyLockDate(client, companyId);
        const companyContext = await readCompanyVatContext(client, companyId);
        const latestSeller = await readCompanySeller(client, companyId);

        const schedResult = await client.query<ScheduleRow>(
          `SELECT ${SCHEDULE_COLUMNS}
           FROM recurring_invoice_schedule
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [companyId, scheduleId],
        );
        const sched = schedResult.rows[0];
        if (!sched) {
          throw new RecurringInvoiceError("not-found", "Recurring schedule not found.");
        }

        if (sched.status === "completed" || !sched.next_run_date) {
          if (onlyWhenDue) return { skipped: true as const, schedule: toSchedule(sched) };
          throw new RecurringInvoiceError("validation", "This recurring schedule has completed.");
        }
        if (sched.status === "paused") {
          if (onlyWhenDue) return { skipped: true as const, schedule: toSchedule(sched) };
          throw new RecurringInvoiceError(
            "validation",
            "Resume this recurring schedule before generating the next invoice.",
          );
        }
        if (onlyWhenDue && sched.next_run_date > asOfDate) {
          return { skipped: true as const, schedule: toSchedule(sched) };
        }

        // Only persist last_error for real execution/accounting/validation failures on an active
        // runnable occurrence, not for manual clicks against already paused/completed schedules.
        recordErrorOnFailure = true;

        const scheduledDate = sched.next_run_date;
        const dueDate = addCalendarDays(scheduledDate, sched.payment_terms_days);
        const occurrenceIndex = sched.next_occurrence_index;
        const effectiveSeller = latestSeller ?? sched.template_terms.seller;

        const baseTerms: InvoiceTerms = {
          ...sched.template_terms,
          ...(effectiveSeller ? { seller: effectiveSeller } : {}),
          issueDate: scheduledDate,
          dueDate,
        };

        const draft = validatedInvoice(() => {
          validateSellerLogo(baseTerms.seller);
          return validateInvoiceTerms(baseTerms);
        });

        try {
          await assertCompanyInvoiceTaxRates(client, companyId, draft, role, companyContext);
        } catch (error) {
          if (error instanceof InvoiceStoreError) {
            throw new RecurringInvoiceError(error.code, error.message);
          }
          throw error;
        }

        const invoiceId = randomUUID();
        let invoiceNumber: string | null = null;
        let runStatus: RecurringRunStatus = "created_draft";

        if (sched.action_mode === "draft") {
          const money = invoiceMonetaryColumns(draft);
          await client.query(
            `INSERT INTO invoice (id, company_id, terms, currency, gross_minor_units, net_minor_units, tax_minor_units)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [
              invoiceId,
              companyId,
              JSON.stringify(draft),
              money.currency,
              money.grossMinorUnits,
              money.netMinorUnits,
              money.taxMinorUnits,
            ],
          );
        } else {
          assertDatesAfterLock(
            lockDate,
            draft.issueDate,
            (message) => new RecurringInvoiceError("conflict", message),
          );
          if (sched.action_mode === "issue_and_email" && !sched.recipient_email) {
            throw new RecurringInvoiceError(
              "validation",
              "Enter a recipient email address for automatic emailing.",
            );
          }
          const issued = validatedInvoice(() => issueInvoice(draft, draft, new Date()));
          const sequence = await client.query<{ last_number: number }>(
            `INSERT INTO invoice_sequence (company_id, last_number) VALUES ($1, 1)
             ON CONFLICT (company_id) DO UPDATE SET last_number = invoice_sequence.last_number + 1
             RETURNING last_number`,
            [companyId],
          );
          const nextNumber = sequence.rows[0];
          if (!nextNumber) throw new Error("Invoice number allocation failed.");
          invoiceNumber = `INV-${String(nextNumber.last_number).padStart(3, "0")}`;
          const money = invoiceMonetaryColumns(issued);
          await client.query(
            `INSERT INTO invoice (
               id, company_id, version, terms, number, share_token,
               issued_from_version, issued_by, currency,
               gross_minor_units, net_minor_units, tax_minor_units
             )
             VALUES ($1, $2, 2, $3, $4, $5, 1, $6, $7, $8, $9, $10)`,
            [
              invoiceId,
              companyId,
              JSON.stringify(issued),
              invoiceNumber,
              randomBytes(32).toString("hex"),
              userId,
              money.currency,
              money.grossMinorUnits,
              money.netMinorUnits,
              money.taxMinorUnits,
            ],
          );
          runStatus = "issued";
        }

        const runId = randomUUID();
        const runInsert = await client.query<RunRow>(
          `WITH inserted AS (
             INSERT INTO recurring_invoice_run (
               id, company_id, schedule_id, occurrence_index, scheduled_date,
               invoice_id, status, triggered_by
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             RETURNING *
           )
           SELECT r.id, r.schedule_id, r.occurrence_index, r.scheduled_date::text,
                  r.invoice_id, $9::text AS invoice_number, r.status, r.error_message,
                  coalesce(u.name, '') AS triggered_by_name, r.ran_at
           FROM inserted r
           LEFT JOIN "user" u ON u.id = r.triggered_by`,
          [
            runId,
            companyId,
            sched.id,
            occurrenceIndex,
            scheduledDate,
            invoiceId,
            runStatus,
            userId,
            invoiceNumber,
          ],
        );
        const insertedRun = runInsert.rows[0];
        if (!insertedRun) throw new Error("Failed to record recurring invoice run.");

        const nextOccurrenceIndex = occurrenceIndex + 1;
        const relativeIndex = nextOccurrenceIndex - sched.anchor_base_index;
        const nextCalc = computeNextRun(
          sched.anchor_date,
          sched.cadence,
          sched.end_date,
          relativeIndex,
        );
        const nextStatus: RecurringScheduleStatus = nextCalc.completed ? "completed" : "active";

        const updatedSchedule = await client.query<ScheduleRow>(
          `UPDATE recurring_invoice_schedule
           SET status = $3,
               next_occurrence_index = $4,
               next_run_date = $5,
               last_run_at = CURRENT_TIMESTAMP,
               last_error = NULL,
               updated_at = CURRENT_TIMESTAMP
           WHERE company_id = $1 AND id = $2
           RETURNING ${SCHEDULE_COLUMNS}`,
          [companyId, sched.id, nextStatus, nextOccurrenceIndex, nextCalc.nextRunDate],
        );
        const finalSchedule = updatedSchedule.rows[0];
        if (!finalSchedule) throw new Error("Failed to advance recurring schedule.");

        return {
          skipped: false as const,
          schedule: toSchedule(finalSchedule),
          run: toRun(insertedRun),
          invoiceId,
          invoiceNumber,
          shouldEmail: sched.action_mode === "issue_and_email",
          recipientEmail: sched.recipient_email,
          emailNote: sched.email_note,
        };
      });
    } catch (error) {
      if (
        authorized &&
        recordErrorOnFailure &&
        error instanceof RecurringInvoiceError &&
        error.code !== "not-found"
      ) {
        // Persist actionable error on the schedule after authorisation, without advancing next_run_date.
        await recordScheduleError(companyId, scheduleId, error.message).catch(() => {});
      }
      throw error;
    }

    if (phase1.skipped) return phase1;

    if (!phase1.shouldEmail || !phase1.recipientEmail) {
      return {
        skipped: false,
        schedule: phase1.schedule,
        run: phase1.run,
        invoiceId: phase1.invoiceId,
        invoiceNumber: phase1.invoiceNumber,
      };
    }

    // Phase 2: Send email outside the DB transaction so no DB connection or locks are held across network I/O.
    let emailError: string | undefined;
    try {
      const outcome = await emailStore.sendInvoiceDocument(
        userId,
        companyId,
        {
          invoiceId: phase1.invoiceId,
          documentKind: "invoice",
          recipientEmail: phase1.recipientEmail,
          note: phase1.emailNote,
        },
        options?.emailOptions,
      );
      if (outcome.error) {
        emailError = outcome.error;
      }
    } catch (error) {
      emailError =
        error instanceof InvoiceEmailError
          ? error.message
          : "The invoice was issued, but emailing it failed.";
    }

    if (!emailError) {
      await database.query(
        `UPDATE recurring_invoice_run
         SET status = 'emailed', error_message = NULL
         WHERE company_id = $1 AND id = $2`,
        [companyId, phase1.run.id],
      );
      return {
        skipped: false,
        schedule: phase1.schedule,
        run: { ...phase1.run, status: "emailed", errorMessage: null },
        invoiceId: phase1.invoiceId,
        invoiceNumber: phase1.invoiceNumber,
      };
    }

    await database.query(
      `UPDATE recurring_invoice_run
       SET error_message = $3
       WHERE company_id = $1 AND id = $2`,
      [companyId, phase1.run.id, emailError.slice(0, 1000)],
    );
    await recordScheduleError(companyId, phase1.schedule.id, emailError);

    return {
      skipped: false,
      schedule: { ...phase1.schedule, lastError: emailError },
      run: { ...phase1.run, errorMessage: emailError },
      invoiceId: phase1.invoiceId,
      invoiceNumber: phase1.invoiceNumber,
      emailError,
    };
  }

  return {
    async listSchedules(userId: string, companyId: string): Promise<RecurringInvoiceSchedule[]> {
      return readOnly(userId, companyId, async (client) => {
        const result = await client.query<ScheduleRow>(
          `SELECT ${SCHEDULE_COLUMNS}
           FROM recurring_invoice_schedule
           WHERE company_id = $1
           ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END,
                    next_run_date ASC NULLS LAST,
                    created_at DESC, id DESC`,
          [companyId],
        );
        return result.rows.map(toSchedule);
      });
    },

    async listRuns(
      userId: string,
      companyId: string,
      scheduleId: string,
    ): Promise<RecurringInvoiceRun[]> {
      if (typeof scheduleId !== "string" || !scheduleId.trim()) {
        throw new RecurringInvoiceError("validation", "Recurring schedule not found.");
      }
      return readOnly(userId, companyId, async (client) => {
        const result = await client.query<RunRow>(
          `SELECT r.id, r.schedule_id, r.occurrence_index, r.scheduled_date::text,
                  r.invoice_id, i.number AS invoice_number, r.status, r.error_message,
                  coalesce(u.name, '') AS triggered_by_name, r.ran_at
           FROM recurring_invoice_run r
           LEFT JOIN invoice i ON i.company_id = r.company_id AND i.id = r.invoice_id
           LEFT JOIN "user" u ON u.id = r.triggered_by
           WHERE r.company_id = $1 AND r.schedule_id = $2
           ORDER BY r.ran_at DESC, r.id DESC
           LIMIT 50`,
          [companyId, scheduleId],
        );
        return result.rows.map(toRun);
      });
    },

    async createSchedule(
      userId: string,
      companyId: string,
      raw: RecurringScheduleInput,
    ): Promise<RecurringInvoiceSchedule> {
      const normalized = normalizeScheduleInput(raw);
      return write(userId, companyId, "invoices.write", async (client, role) => {
        const companyContext = await readCompanyVatContext(client, companyId);
        const latestSeller = await readCompanySeller(client, companyId);
        const effectiveTerms: InvoiceTerms = {
          ...normalized.templateTerms,
          ...(latestSeller && !normalized.templateTerms.seller ? { seller: latestSeller } : {}),
        };
        try {
          await assertCompanyInvoiceTaxRates(
            client,
            companyId,
            effectiveTerms,
            role,
            companyContext,
          );
        } catch (error) {
          if (error instanceof InvoiceStoreError) {
            throw new RecurringInvoiceError(error.code, error.message);
          }
          throw error;
        }
        if (normalized.actionMode !== "draft") {
          validatedInvoice(() =>
            validateInvoiceForIssue({
              ...effectiveTerms,
              ...(latestSeller ? { seller: latestSeller } : {}),
            }),
          );
        }

        const id = randomUUID();
        const result = await client.query<ScheduleRow>(
          `INSERT INTO recurring_invoice_schedule (
             id, company_id, name, status, cadence, action_mode,
             anchor_date, end_date, anchor_base_index, next_occurrence_index, next_run_date,
             payment_terms_days, recipient_email, email_note, template_terms,
             created_by, authorized_by
           )
           VALUES ($1, $2, $3, 'active', $4, $5, $6, $7, 0, 0, $6, $8, $9, $10, $11, $12, $12)
           RETURNING ${SCHEDULE_COLUMNS}`,
          [
            id,
            companyId,
            normalized.name,
            normalized.cadence,
            normalized.actionMode,
            normalized.anchorDate,
            normalized.endDate,
            normalized.paymentTermsDays,
            normalized.recipientEmail,
            normalized.emailNote,
            JSON.stringify(effectiveTerms),
            userId,
          ],
        );
        const created = result.rows[0];
        if (!created) throw new Error("Failed to create recurring invoice schedule.");
        return toSchedule(created);
      });
    },

    async updateSchedule(
      userId: string,
      companyId: string,
      scheduleId: string,
      raw: RecurringScheduleInput,
    ): Promise<RecurringInvoiceSchedule> {
      if (typeof scheduleId !== "string" || !scheduleId.trim()) {
        throw new RecurringInvoiceError("validation", "Recurring schedule not found.");
      }
      const normalized = normalizeScheduleInput(raw);
      return write(userId, companyId, "invoices.write", async (client, role) => {
        const companyContext = await readCompanyVatContext(client, companyId);
        const latestSeller = await readCompanySeller(client, companyId);
        const existingResult = await client.query<ScheduleRow>(
          `SELECT ${SCHEDULE_COLUMNS}
           FROM recurring_invoice_schedule
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [companyId, scheduleId],
        );
        const existing = existingResult.rows[0];
        if (!existing) {
          throw new RecurringInvoiceError("not-found", "Recurring schedule not found.");
        }

        // Preserve existing anchor/month-end cadence when editing a schedule that has already run:
        // - If the caller submits the existing next_run_date (UI edit of an active schedule) or the
        //   historical anchor_date with unchanged cadence, keep anchor_date & anchor_base_index as-is.
        // - If cadence changes on a schedule that has already run without explicitly picking a new
        //   future date, re-anchor at existing.next_run_date (never rewinding to a past anchor_date).
        // - If the caller explicitly changes the next/start date, re-anchor to normalized.anchorDate.
        const hasPriorRuns = existing.next_occurrence_index > 0;
        const cadenceChanged = existing.cadence !== normalized.cadence;
        const dateMatchesExistingAnchor = normalized.anchorDate === existing.anchor_date;
        const dateMatchesExistingNext =
          existing.next_run_date !== null && normalized.anchorDate === existing.next_run_date;

        let effectiveAnchorDate: string;
        let anchorBaseIndex: number;
        if (!hasPriorRuns) {
          effectiveAnchorDate = normalized.anchorDate;
          anchorBaseIndex = 0;
        } else if (!cadenceChanged && (dateMatchesExistingNext || dateMatchesExistingAnchor)) {
          effectiveAnchorDate = existing.anchor_date;
          anchorBaseIndex = existing.anchor_base_index;
        } else if (cadenceChanged && dateMatchesExistingAnchor && existing.next_run_date) {
          effectiveAnchorDate = existing.next_run_date;
          anchorBaseIndex = existing.next_occurrence_index;
        } else {
          effectiveAnchorDate = normalized.anchorDate;
          anchorBaseIndex = existing.next_occurrence_index;
        }

        if (normalized.endDate && normalized.endDate < effectiveAnchorDate) {
          throw new RecurringInvoiceError(
            "validation",
            "End date must be on or after the next invoice date.",
          );
        }

        const relativeIndex = existing.next_occurrence_index - anchorBaseIndex;
        const nextCalc = computeNextRun(
          effectiveAnchorDate,
          normalized.cadence,
          normalized.endDate,
          relativeIndex,
        );
        const nextStatus: RecurringScheduleStatus = nextCalc.completed
          ? "completed"
          : existing.status === "paused"
            ? "paused"
            : "active";

        const nextDateForCheck = nextCalc.nextRunDate ?? effectiveAnchorDate;
        const effectiveTerms: InvoiceTerms = {
          ...normalized.templateTerms,
          issueDate: nextDateForCheck,
          dueDate: addCalendarDays(nextDateForCheck, normalized.paymentTermsDays),
          ...(latestSeller && !normalized.templateTerms.seller ? { seller: latestSeller } : {}),
        };
        try {
          await assertCompanyInvoiceTaxRates(
            client,
            companyId,
            effectiveTerms,
            role,
            companyContext,
          );
        } catch (error) {
          if (error instanceof InvoiceStoreError) {
            throw new RecurringInvoiceError(error.code, error.message);
          }
          throw error;
        }
        if (normalized.actionMode !== "draft") {
          validatedInvoice(() =>
            validateInvoiceForIssue({
              ...effectiveTerms,
              ...(latestSeller ? { seller: latestSeller } : {}),
            }),
          );
        }

        const result = await client.query<ScheduleRow>(
          `UPDATE recurring_invoice_schedule
           SET name = $3,
               status = $4,
               cadence = $5,
               action_mode = $6,
               anchor_date = $7,
               end_date = $8,
               anchor_base_index = $9,
               next_run_date = $10,
               payment_terms_days = $11,
               recipient_email = $12,
               email_note = $13,
               template_terms = $14,
               authorized_by = $15,
               last_error = NULL,
               updated_at = CURRENT_TIMESTAMP
           WHERE company_id = $1 AND id = $2
           RETURNING ${SCHEDULE_COLUMNS}`,
          [
            companyId,
            scheduleId,
            normalized.name,
            nextStatus,
            normalized.cadence,
            normalized.actionMode,
            effectiveAnchorDate,
            normalized.endDate,
            anchorBaseIndex,
            nextCalc.nextRunDate,
            normalized.paymentTermsDays,
            normalized.recipientEmail,
            normalized.emailNote,
            JSON.stringify(effectiveTerms),
            userId,
          ],
        );
        const updated = result.rows[0];
        if (!updated) throw new Error("Failed to update recurring invoice schedule.");
        return toSchedule(updated);
      });
    },

    async setScheduleStatus(
      userId: string,
      companyId: string,
      scheduleId: string,
      status: "active" | "paused",
    ): Promise<RecurringInvoiceSchedule> {
      if (typeof scheduleId !== "string" || !scheduleId.trim()) {
        throw new RecurringInvoiceError("validation", "Recurring schedule not found.");
      }
      if (status !== "active" && status !== "paused") {
        throw new RecurringInvoiceError("validation", "Choose a valid schedule status.");
      }
      return write(userId, companyId, "invoices.write", async (client) => {
        const existingResult = await client.query<ScheduleRow>(
          `SELECT ${SCHEDULE_COLUMNS}
           FROM recurring_invoice_schedule
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [companyId, scheduleId],
        );
        const existing = existingResult.rows[0];
        if (!existing) {
          throw new RecurringInvoiceError("not-found", "Recurring schedule not found.");
        }
        if (existing.status === "completed") {
          throw new RecurringInvoiceError(
            "validation",
            "Completed schedules cannot be paused or resumed.",
          );
        }
        const result = await client.query<ScheduleRow>(
          `UPDATE recurring_invoice_schedule
           SET status = $3,
               authorized_by = CASE WHEN $3 = 'active' THEN $4 ELSE authorized_by END,
               last_error = CASE WHEN $3 = 'active' THEN NULL ELSE last_error END,
               updated_at = CURRENT_TIMESTAMP
           WHERE company_id = $1 AND id = $2
           RETURNING ${SCHEDULE_COLUMNS}`,
          [companyId, scheduleId, status, userId],
        );
        const updated = result.rows[0];
        if (!updated) throw new Error("Failed to update schedule status.");
        return toSchedule(updated);
      });
    },

    async deleteSchedule(userId: string, companyId: string, scheduleId: string): Promise<void> {
      if (typeof scheduleId !== "string" || !scheduleId.trim()) {
        throw new RecurringInvoiceError("validation", "Recurring schedule not found.");
      }
      await write(userId, companyId, "invoices.write", async (client) => {
        const result = await client.query(
          "DELETE FROM recurring_invoice_schedule WHERE company_id = $1 AND id = $2",
          [companyId, scheduleId],
        );
        if ((result.rowCount ?? 0) === 0) {
          throw new RecurringInvoiceError("not-found", "Recurring schedule not found.");
        }
      });
    },

    runSchedule,

    async runDueForCompany(
      userId: string,
      companyId: string,
      options?: { asOfDate?: string; emailOptions?: SendInvoiceDocumentOptions },
    ): Promise<RunDueSchedulesSummary> {
      const asOfDate = options?.asOfDate ?? todayUtcDate();
      if (!isValidIsoDate(asOfDate)) {
        throw new RecurringInvoiceError("validation", "Enter a valid run date.");
      }
      // Verify write permission up front and select currently due schedule IDs, prioritising
      // healthy schedules (last_error IS NULL) so failing ones cannot starve healthy schedules.
      const dueRows = await write(userId, companyId, "invoices.write", async (client) => {
        const result = await client.query<{ id: string; name: string }>(
          `SELECT id, name
           FROM recurring_invoice_schedule
           WHERE company_id = $1 AND status = 'active'
             AND next_run_date IS NOT NULL AND next_run_date <= $2
           ORDER BY (last_error IS NOT NULL) ASC, next_run_date ASC, id ASC
           LIMIT 50`,
          [companyId, asOfDate],
        );
        return result.rows;
      });

      const summary: RunDueSchedulesSummary = {
        processed: 0,
        createdDrafts: 0,
        issued: 0,
        emailed: 0,
        emailFailed: 0,
        failed: 0,
        results: [],
      };

      for (const row of dueRows) {
        try {
          const outcome = await runSchedule(userId, companyId, row.id, {
            onlyWhenDue: true,
            asOfDate,
            emailOptions: options?.emailOptions,
          });
          if (outcome.skipped) continue;
          summary.processed += 1;
          if (outcome.run.status === "created_draft") summary.createdDrafts += 1;
          else if (outcome.run.status === "emailed") summary.emailed += 1;
          else if (outcome.run.status === "issued") summary.issued += 1;
          if (outcome.emailError) summary.emailFailed += 1;
          summary.results.push({
            scheduleId: row.id,
            scheduleName: row.name,
            status: outcome.run.status,
            invoiceId: outcome.invoiceId,
            invoiceNumber: outcome.invoiceNumber,
            ...(outcome.emailError ? { error: outcome.emailError } : {}),
          });
        } catch (error) {
          summary.processed += 1;
          summary.failed += 1;
          summary.results.push({
            scheduleId: row.id,
            scheduleName: row.name,
            status: "failed",
            error:
              error instanceof RecurringInvoiceError
                ? error.message
                : "Could not generate recurring invoice.",
          });
        }
      }
      return summary;
    },

    /**
     * Headless cron entry point: runs at most one due occurrence per active schedule across
     * companies, prioritising healthy schedules so failing ones cannot starve other tenants, and
     * verifying each schedule's `authorized_by` member still holds `invoices.write` permission
     * inside the company transaction (never relying on an implicit owner default).
     */
    async runAllDueForCron(options?: {
      asOfDate?: string;
      limit?: number;
      emailOptions?: SendInvoiceDocumentOptions;
    }): Promise<RunDueSchedulesSummary> {
      const asOfDate = options?.asOfDate ?? todayUtcDate();
      if (!isValidIsoDate(asOfDate)) {
        throw new RecurringInvoiceError("validation", "Enter a valid run date.");
      }
      const limit = Math.min(Math.max(options?.limit ?? 100, 1), 500);
      const dueRows = await database.query<{
        id: string;
        company_id: string;
        name: string;
        authorized_by: string;
      }>(
        `SELECT id, company_id, name, authorized_by
         FROM recurring_invoice_schedule
         WHERE status = 'active'
           AND next_run_date IS NOT NULL
           AND next_run_date <= $1
         ORDER BY (last_error IS NOT NULL) ASC, next_run_date ASC, id ASC
         LIMIT $2`,
        [asOfDate, limit],
      );

      const summary: RunDueSchedulesSummary = {
        processed: 0,
        createdDrafts: 0,
        issued: 0,
        emailed: 0,
        emailFailed: 0,
        failed: 0,
        results: [],
      };

      for (const row of dueRows.rows) {
        try {
          const outcome = await runSchedule(row.authorized_by, row.company_id, row.id, {
            onlyWhenDue: true,
            asOfDate,
            emailOptions: options?.emailOptions,
          });
          if (outcome.skipped) continue;
          summary.processed += 1;
          if (outcome.run.status === "created_draft") summary.createdDrafts += 1;
          else if (outcome.run.status === "emailed") summary.emailed += 1;
          else if (outcome.run.status === "issued") summary.issued += 1;
          if (outcome.emailError) summary.emailFailed += 1;
          summary.results.push({
            scheduleId: row.id,
            scheduleName: row.name,
            status: outcome.run.status,
            invoiceId: outcome.invoiceId,
            invoiceNumber: outcome.invoiceNumber,
            ...(outcome.emailError ? { error: outcome.emailError } : {}),
          });
        } catch (error) {
          summary.processed += 1;
          summary.failed += 1;
          let message =
            error instanceof RecurringInvoiceError
              ? error.message
              : "Could not generate recurring invoice.";
          // If the acting member lost membership or write permission, pause the schedule with a
          // clear error so an authorised member can edit or resume it to take ownership.
          if (
            error instanceof RecurringInvoiceError &&
            (error.code === "not-found" || error.message === t("server.insufficientPermission"))
          ) {
            message =
              "The member who last updated this schedule no longer has permission to issue invoices. Resume or edit the schedule to reactivate it.";
            await pauseScheduleWithError(row.company_id, row.id, message).catch(() => {});
          }
          summary.results.push({
            scheduleId: row.id,
            scheduleName: row.name,
            status: "failed",
            error: message,
          });
        }
      }
      return summary;
    },
  };
}
