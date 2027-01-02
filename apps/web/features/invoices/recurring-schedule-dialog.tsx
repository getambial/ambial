"use client";

import {
  type BillingCustomer,
  type BillingParty,
  type InvoiceTerms,
  invoiceCurrency,
  invoiceSections,
  validateInvoiceTerms,
} from "@ambial/core/invoices";
import { createMoney, type Currency, moneyDecimal } from "@ambial/core/money";
import type { TaxRate } from "@ambial/core/tax";
import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Feedback } from "@/components/ui/feedback";
import { NativeSelect } from "@/components/ui/native-select";
import { TextField } from "@/components/ui/text-field";
import { Textarea } from "@/components/ui/textarea";
import { useOptionalShell } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import { canRecordVatOn } from "@/lib/company-capabilities";
import { nativeCurrencies, rescaleExactDecimalInput } from "@/lib/currencies";
import { invoiceValidationMessage } from "@/lib/invoice-validation-message";
import {
  addCalendarDays,
  isValidIsoDate,
  MAX_RECURRING_EMAIL_NOTE_LENGTH,
  MAX_RECURRING_NAME_LENGTH,
  type RecurringActionMode,
  type RecurringCadence,
  type RecurringInvoiceSchedule,
  type RecurringScheduleInput,
} from "@/lib/recurring-invoices";
import { toInvoiceLineTax } from "@/lib/vat";
import { BuyerPicker } from "./billing-parties";
import type { InvoiceActionResult } from "./invoice-actions";
import { InvoiceLinesEditor } from "./invoice-lines-editor";

function defaultTemplateTerms(
  seller: BillingParty,
  currency: Currency,
  anchorDate: string,
  paymentTermsDays: number,
  defaultVatRate?: TaxRate,
): InvoiceTerms {
  const zero = moneyDecimal(createMoney(0n, currency));
  return {
    customer: "",
    description: "",
    amount: zero,
    currency,
    issueDate: anchorDate,
    dueDate: addCalendarDays(anchorDate, paymentTermsDays),
    seller,
    sections: [
      {
        id: "recurring-sec-1",
        title: t("invoices.services"),
        lines: [
          {
            id: "recurring-line-1",
            description: "",
            quantity: "1",
            rate: zero,
            unit: "",
            ...(defaultVatRate ? { tax: toInvoiceLineTax(defaultVatRate) } : {}),
          },
        ],
      },
    ],
  };
}

export function RecurringScheduleDialog({
  companyName,
  existing,
  customers,
  seller,
  vatRates,
  emailConfigured,
  onSaveCustomer,
  onCustomerSaved,
  onSubmit,
  onSaved,
  onClose,
}: {
  companyName: string;
  existing: RecurringInvoiceSchedule | null;
  customers: BillingCustomer[];
  seller: BillingParty;
  vatRates: readonly TaxRate[];
  emailConfigured: boolean;
  onSaveCustomer: (customer: BillingCustomer) => Promise<InvoiceActionResult<BillingCustomer>>;
  onCustomerSaved: (customer: BillingCustomer) => void;
  onSubmit: (
    input: RecurringScheduleInput,
  ) => Promise<InvoiceActionResult<RecurringInvoiceSchedule>>;
  onSaved: (schedule: RecurringInvoiceSchedule) => void;
  onClose: () => void;
}) {
  const shell = useOptionalShell();
  const today = new Date().toISOString().slice(0, 10);
  const defaultCurrency = shell?.company.reportingCurrency ?? "GBP";
  const defaultTermsDays = seller.paymentTermsDays ?? 30;
  const hasPriorRuns = Boolean(existing && existing.nextOccurrenceIndex > 0);
  const initialAnchor =
    hasPriorRuns && existing?.nextRunDate ? existing.nextRunDate : (existing?.anchorDate ?? today);
  const initialVatEligible = shell
    ? canRecordVatOn(shell.company, initialAnchor, shell.capabilities.role)
    : vatRates.length > 0;
  const defaultVatRate = initialVatEligible
    ? (vatRates.find((rate) => rate.treatment === "standard") ?? vatRates[0])
    : undefined;

  const [name, setName] = useState(existing?.name ?? "");
  const [cadence, setCadence] = useState<RecurringCadence>(existing?.cadence ?? "monthly");
  const [actionMode, setActionMode] = useState<RecurringActionMode>(
    existing?.actionMode ?? "draft",
  );
  const [anchorDate, setAnchorDate] = useState(initialAnchor);
  const [endDate, setEndDate] = useState(existing?.endDate ?? "");
  const [paymentTermsDays, setPaymentTermsDays] = useState(
    String(existing?.paymentTermsDays ?? defaultTermsDays),
  );
  const [recipientEmail, setRecipientEmail] = useState(existing?.recipientEmail ?? "");
  const [emailNote, setEmailNote] = useState(existing?.emailNote ?? "");
  const [terms, setTerms] = useState<InvoiceTerms>(
    () =>
      existing?.templateTerms ??
      defaultTemplateTerms(
        seller,
        defaultCurrency,
        initialAnchor,
        defaultTermsDays,
        defaultVatRate,
      ),
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  const formId = useId();
  const currency = invoiceCurrency(terms);
  const effectiveVatDate = isValidIsoDate(anchorDate) ? anchorDate : today;
  const vatEligible = shell
    ? canRecordVatOn(shell.company, effectiveVatDate, shell.capabilities.role)
    : vatRates.length > 0;
  const hasTaxLines = invoiceSections(terms).some((section) =>
    section.lines.some((line) => line.tax !== undefined),
  );

  function removeVatFromAllLines() {
    updateTerms({
      sections: invoiceSections(terms).map((section) => ({
        ...section,
        lines: section.lines.map(({ tax: _tax, ...line }) => line),
      })),
    });
  }

  function updateTerms(patch: Partial<InvoiceTerms>) {
    setTerms((current) => ({ ...current, ...patch }));
    if (error) setError("");
  }

  function selectCustomer(customer: BillingCustomer) {
    updateTerms({ customer: customer.name, buyer: customer });
    if (!recipientEmail.trim() && customer.email) {
      setRecipientEmail(customer.email);
    }
  }

  async function handleSubmit() {
    if (pending) return;
    const trimmedName = name.trim();
    if (!trimmedName || trimmedName.length > MAX_RECURRING_NAME_LENGTH) {
      setError(t("invoices.validationScheduleNameRequired"));
      return;
    }
    if (!isValidIsoDate(anchorDate)) {
      setError(t("invoices.validationStartDateInvalid"));
      return;
    }
    if (endDate && (!isValidIsoDate(endDate) || endDate < anchorDate)) {
      setError(t("invoices.validationEndDateBeforeStart"));
      return;
    }
    const parsedDays = Number(paymentTermsDays);
    if (!Number.isInteger(parsedDays) || parsedDays < 0 || parsedDays > 365) {
      setError(t("invoices.validationPaymentTermsInvalid"));
      return;
    }
    if (actionMode === "issue_and_email" && !recipientEmail.trim()) {
      setError(t("invoices.emailRecipientInvalid"));
      return;
    }

    const candidateTerms: InvoiceTerms = {
      ...terms,
      seller: terms.seller ?? seller,
      issueDate: anchorDate,
      dueDate: addCalendarDays(anchorDate, parsedDays),
    };
    let validatedTemplate: InvoiceTerms;
    try {
      validatedTemplate = validateInvoiceTerms(candidateTerms);
    } catch (validationError) {
      setError(invoiceValidationMessage(validationError, t("invoices.recurringSaveFailed")));
      return;
    }

    setPending(true);
    setError("");
    try {
      const result = await onSubmit({
        name: trimmedName,
        cadence,
        actionMode,
        anchorDate,
        endDate: endDate || null,
        paymentTermsDays: parsedDays,
        recipientEmail: actionMode === "issue_and_email" ? recipientEmail.trim() || null : null,
        emailNote: actionMode === "issue_and_email" ? emailNote.trim() || null : null,
        templateTerms: validatedTemplate,
      });
      if ("error" in result) {
        setError(result.error);
        return;
      }
      onSaved(result.data);
      onClose();
    } catch {
      setError(t("invoices.recurringSaveFailed"));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog
      eyebrow={companyName}
      title={existing ? t("invoices.editRecurringInvoice") : t("invoices.newRecurringInvoice")}
      onClose={() => {
        if (!pending) onClose();
      }}
    >
      <form
        className="grid gap-4 p-6"
        onSubmit={(event) => {
          event.preventDefault();
          void handleSubmit();
        }}
      >
        {error ? (
          <Feedback tone="danger" title={t("invoices.recurringScheduleCheck")}>
            <p>{error}</p>
          </Feedback>
        ) : null}

        <TextField
          id={`${formId}-name`}
          label={t("invoices.scheduleName")}
          placeholder={t("invoices.scheduleNamePlaceholder")}
          maxLength={MAX_RECURRING_NAME_LENGTH}
          required
          disabled={pending}
          value={name}
          onChange={(event) => {
            setName(event.currentTarget.value);
            if (error) setError("");
          }}
        />

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="grid gap-1.5">
            <label htmlFor={`${formId}-cadence`} className="text-body font-medium text-foreground">
              {t("invoices.cadence")}
            </label>
            <NativeSelect
              id={`${formId}-cadence`}
              disabled={pending}
              value={cadence}
              onChange={(event) => setCadence(event.currentTarget.value as RecurringCadence)}
            >
              <option value="monthly">{t("invoices.cadenceMonthly")}</option>
              <option value="quarterly">{t("invoices.cadenceQuarterly")}</option>
              <option value="yearly">{t("invoices.cadenceYearly")}</option>
            </NativeSelect>
          </div>
          <div className="grid gap-1.5">
            <label htmlFor={`${formId}-mode`} className="text-body font-medium text-foreground">
              {t("invoices.whenDue")}
            </label>
            <NativeSelect
              id={`${formId}-mode`}
              disabled={pending}
              value={actionMode}
              onChange={(event) => setActionMode(event.currentTarget.value as RecurringActionMode)}
            >
              <option value="draft">{t("invoices.modeDraft")}</option>
              <option value="issue">{t("invoices.modeIssue")}</option>
              <option value="issue_and_email">{t("invoices.modeIssueAndEmail")}</option>
            </NativeSelect>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <TextField
            id={`${formId}-start`}
            type="date"
            label={hasPriorRuns ? t("invoices.nextInvoiceDate") : t("invoices.startDate")}
            required
            disabled={pending}
            value={anchorDate}
            onChange={(event) => setAnchorDate(event.currentTarget.value)}
          />
          <TextField
            id={`${formId}-end`}
            type="date"
            label={t("invoices.endDateOptional")}
            min={anchorDate}
            disabled={pending}
            value={endDate}
            onChange={(event) => setEndDate(event.currentTarget.value)}
          />
          <TextField
            id={`${formId}-terms`}
            type="number"
            min={0}
            max={365}
            step={1}
            label={t("invoices.paymentTermsDays")}
            required
            disabled={pending}
            value={paymentTermsDays}
            onChange={(event) => setPaymentTermsDays(event.currentTarget.value)}
          />
        </div>

        {actionMode === "issue_and_email" ? (
          <div className="grid gap-3 rounded-md border border-border bg-subtle/50 p-4">
            {!emailConfigured ? (
              <Feedback tone="info" title={t("invoices.emailNotConfiguredTitle")}>
                <p>{t("invoices.recurringEmailNotConfiguredHelp")}</p>
              </Feedback>
            ) : null}
            <TextField
              id={`${formId}-recipient`}
              type="email"
              label={t("invoices.recipientEmail")}
              placeholder={t("invoices.recipientEmailPlaceholder")}
              required
              disabled={pending}
              value={recipientEmail}
              onChange={(event) => setRecipientEmail(event.currentTarget.value)}
            />
            <div className="grid gap-1.5">
              <label htmlFor={`${formId}-note`} className="text-body font-medium text-foreground">
                {t("invoices.personalNote")}
              </label>
              <Textarea
                id={`${formId}-note`}
                rows={2}
                maxLength={MAX_RECURRING_EMAIL_NOTE_LENGTH}
                disabled={pending}
                placeholder={t("invoices.personalNotePlaceholder")}
                value={emailNote}
                onChange={(event) => setEmailNote(event.currentTarget.value)}
              />
            </div>
          </div>
        ) : null}

        <BuyerPicker
          openAddress={false}
          value={
            terms.buyer ?? {
              id: "",
              name: terms.customer,
              addressLine1: "",
              addressLine2: "",
              city: "",
              postalCode: "",
              country: "",
              email: "",
            }
          }
          customers={customers}
          onSelect={selectCustomer}
          onSave={async (customer) => {
            const result = await onSaveCustomer(customer);
            if ("error" in result) throw new Error(result.error);
            onCustomerSaved(result.data);
            selectCustomer(result.data);
          }}
        />

        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_130px]">
          <TextField
            id={`${formId}-desc`}
            label={t("invoices.description")}
            required
            disabled={pending}
            value={terms.description.replace(/\r?\n|\r/g, " ")}
            onChange={(event) => updateTerms({ description: event.currentTarget.value })}
          />
          <div className="grid gap-1.5">
            <label htmlFor={`${formId}-currency`} className="text-body font-medium text-foreground">
              {t("invoices.currency")}
            </label>
            <NativeSelect
              id={`${formId}-currency`}
              disabled={pending}
              value={currency}
              onChange={(event) => {
                const nextCurrency = event.currentTarget.value as Currency;
                updateTerms({
                  currency: nextCurrency,
                  amount: rescaleExactDecimalInput(terms.amount, nextCurrency),
                  ...(terms.sections
                    ? {
                        sections: terms.sections.map((section) => ({
                          ...section,
                          lines: section.lines.map((line) => ({
                            ...line,
                            rate: rescaleExactDecimalInput(line.rate, nextCurrency),
                          })),
                        })),
                      }
                    : {}),
                });
              }}
            >
              {nativeCurrencies.map((code) => (
                <option key={code} value={code}>
                  {code}
                </option>
              ))}
            </NativeSelect>
          </div>
        </div>

        {!vatEligible && hasTaxLines ? (
          <Feedback tone="warning" title={t("invoices.vatIneligibleDraftTitle")}>
            <p className="mb-2">{t("invoices.vatIneligibleDraftBody")}</p>
            <Button type="button" size="sm" variant="secondary" onClick={removeVatFromAllLines}>
              {t("invoices.removeVatFromAllLines")}
            </Button>
          </Feedback>
        ) : null}

        <InvoiceLinesEditor
          currency={currency}
          sections={invoiceSections(terms)}
          vatRates={vatEligible ? vatRates : []}
          vatEligible={vatEligible}
          onChange={(sections) => updateTerms({ sections })}
        />

        <div className="flex flex-wrap justify-end gap-2 pt-2">
          <Button variant="secondary" disabled={pending} onClick={onClose}>
            {t("invoices.cancel")}
          </Button>
          <Button type="submit" variant="primary" loading={pending} disabled={pending}>
            {existing ? t("invoices.saveSchedule") : t("invoices.createSchedule")}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
