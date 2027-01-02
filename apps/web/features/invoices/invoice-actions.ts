import type { BillingCustomer, InvoiceTerms } from "@ambial/core/invoices";
import type {
  InvoiceEmailDeliveryRecord,
  InvoiceEmailDocumentKind,
  InvoiceRecord,
} from "@/lib/invoices";
import type {
  RecurringInvoiceRun,
  RecurringInvoiceSchedule,
  RecurringScheduleInput,
} from "@/lib/recurring-invoices";

export type InvoiceActionResult<T> = { data: T } | { error: string; conflict?: boolean };
export type SendInvoiceEmailResult =
  | { data: InvoiceEmailDeliveryRecord }
  | { error: string; delivery?: InvoiceEmailDeliveryRecord };
export type RunRecurringScheduleActionResult = {
  schedule: RecurringInvoiceSchedule;
  invoiceId: string;
  invoiceNumber: string | null;
  status: RecurringInvoiceRun["status"];
  emailError?: string;
};
export type RunDueRecurringActionResult = {
  processed: number;
  createdDrafts: number;
  issued: number;
  emailed: number;
  emailFailed: number;
  failed: number;
  schedules: RecurringInvoiceSchedule[];
};
export type InvoiceActions = {
  saveDraft: (
    id: string | null,
    version: number | null,
    terms: InvoiceTerms,
  ) => Promise<InvoiceActionResult<InvoiceRecord>>;
  issue: (
    id: string,
    version: number,
    terms: InvoiceTerms,
  ) => Promise<InvoiceActionResult<InvoiceRecord>>;
  saveCustomer: (customer: BillingCustomer) => Promise<InvoiceActionResult<BillingCustomer>>;
  voidInvoice?: (
    id: string,
    version: number,
    reason: string,
  ) => Promise<InvoiceActionResult<InvoiceRecord>>;
  issueCreditNote?: (
    id: string,
    version: number,
    input: { issueDate: string; reason: string },
  ) => Promise<InvoiceActionResult<InvoiceRecord>>;
  sendEmail?: (input: {
    invoiceId: string;
    documentKind: InvoiceEmailDocumentKind;
    recipientEmail: string;
    note?: string;
  }) => Promise<SendInvoiceEmailResult>;
  createRecurring?: (
    input: RecurringScheduleInput,
  ) => Promise<InvoiceActionResult<RecurringInvoiceSchedule>>;
  updateRecurring?: (
    scheduleId: string,
    input: RecurringScheduleInput,
  ) => Promise<InvoiceActionResult<RecurringInvoiceSchedule>>;
  setRecurringStatus?: (
    scheduleId: string,
    status: "active" | "paused",
  ) => Promise<InvoiceActionResult<RecurringInvoiceSchedule>>;
  deleteRecurring?: (scheduleId: string) => Promise<InvoiceActionResult<{ deleted: true }>>;
  runRecurring?: (
    scheduleId: string,
  ) => Promise<InvoiceActionResult<RunRecurringScheduleActionResult>>;
  runDueRecurring?: () => Promise<InvoiceActionResult<RunDueRecurringActionResult>>;
};
