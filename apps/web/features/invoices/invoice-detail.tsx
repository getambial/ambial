"use client";

import { invoiceValidationMessage } from "@/lib/invoice-validation-message";

import { t } from "@/i18n";

import {
  type BillingCustomer,
  type BillingParty,
  type Invoice,
  type InvoiceTerms,
  invoiceCurrency,
  invoiceDueDate,
  invoiceSections,
  sameBillingParty,
  validateInvoiceForIssue,
  validateInvoiceTerms,
} from "@ambial/core/invoices";
import { createMoney, type Currency, moneyDecimal, parseMoney } from "@ambial/core/money";
import type { TaxRate } from "@ambial/core/tax";
import { Ban, Copy, Download, ExternalLink, FileMinus, Mail, Pencil, Send } from "lucide-react";
import { type MouseEvent, useEffect, useId, useState } from "react";

import { MoneyAmount } from "@/components/money/money-amount";
import { Badge } from "@/components/ui/badge";
import { Button, ButtonLink, buttonVariants } from "@/components/ui/button";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog } from "@/components/ui/dialog";
import { Feedback } from "@/components/ui/feedback";
import { NativeSelect } from "@/components/ui/native-select";
import { TextField } from "@/components/ui/text-field";
import { Textarea } from "@/components/ui/textarea";
import { missingBillingAddressField } from "@/lib/billing-address";
import { canRecordVatOn, hasCompanyPermission } from "@/lib/company-capabilities";
import { nativeCurrencies, rescaleExactDecimalInput } from "@/lib/currencies";
import { useOptionalShell } from "@/features/shell/shell-context";
import { formatDate } from "@/lib/format";
import { isDateLocked } from "@/lib/period-locks";
import {
  type InvoiceEmailDeliveryRecord,
  type InvoiceEmailDocumentKind,
  type InvoiceRecord,
  publicCreditNotePath,
  publicCreditNotePdfPath,
  publicInvoicePath,
  publicInvoicePdfPath,
} from "@/lib/invoices";
import { MAX_REVERSAL_REASON_LENGTH } from "@/lib/treatments";
import { cn } from "@/lib/utils";
import { toInvoiceLineTax } from "@/lib/vat";
import { BuyerPicker, PartyDetails, SellerEditor } from "./billing-parties";
import { InvoicePaymentInstructions, SellerDetails } from "./billing-party-details";
import type { InvoiceActions } from "./invoice-actions";
import { InvoiceConfirmation } from "./invoice-confirmation";
import { InvoiceLinesEditor } from "./invoice-lines-editor";
import { InvoiceLinesSummary, InvoiceTotalsBreakdown } from "./invoice-lines-summary";
import { InvoiceStatus } from "./invoice-status";
import { SendInvoiceEmailDialog } from "./send-invoice-email-dialog";

const EDIT_FORM_ID = "invoice-edit-form";
const EMPTY_DELIVERIES: InvoiceEmailDeliveryRecord[] = [];

export function InvoiceDetail({
  record,
  companyName,
  customers,
  seller,
  vatRates = [],
  emailConfigured = false,
  emailDeliveries = EMPTY_DELIVERIES,
  actions,
  onSaved,
  onCustomerSaved,
  onCancelNew,
}: {
  record: InvoiceRecord | null;
  companyName: string;
  customers: BillingCustomer[];
  seller: BillingParty;
  vatRates?: readonly TaxRate[];
  emailConfigured?: boolean;
  emailDeliveries?: InvoiceEmailDeliveryRecord[];
  actions: InvoiceActions;
  onSaved: (record: InvoiceRecord) => void;
  onCustomerSaved: (customer: BillingCustomer) => void;
  onCancelNew: () => void;
}) {
  const shell = useOptionalShell();
  const canWriteInvoices = shell
    ? hasCompanyPermission(shell.capabilities.role, "invoices.write")
    : true;
  const lockDate = shell?.company.lockDate ?? null;
  const defaultCurrency = shell?.company.reportingCurrency ?? "GBP";
  const today = new Date().toISOString().slice(0, 10);
  const defaultDateVatEligible = shell
    ? canRecordVatOn(shell.company, today, shell.capabilities.role)
    : vatRates.length > 0;
  const defaultVatRate = defaultDateVatEligible
    ? (vatRates.find((rate) => rate.treatment === "standard") ?? vatRates[0])
    : undefined;
  const invoice: Invoice = record?.invoice ?? emptyInvoice(seller, defaultVatRate, defaultCurrency);
  const voided = record?.voided ?? null;
  const creditNote = record?.creditNote ?? null;
  const status = voided
    ? "void"
    : creditNote
      ? "credited"
      : invoice.payment
        ? "paid"
        : invoice.issuedAt
          ? "issued"
          : "draft";
  const shareToken = status === "draft" || status === "void" ? null : record?.shareToken;
  const invoiceNumber =
    record?.number ?? (record ? t("invoices.draftInvoice") : t("invoices.newInvoice"));
  const voidReasonId = useId();
  const creditNoteId = useId();
  const locked = isDateLocked(invoice.issueDate, lockDate);
  const nextOpenDate = (() => {
    if (!lockDate) return null;
    const d = new Date(`${lockDate}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
  })();
  const minCreditDate =
    [invoice.issueDate, ...(nextOpenDate ? [nextOpenDate] : [])].sort().at(-1) ?? invoice.issueDate;
  const defaultCreditDate = [today, minCreditDate].sort().at(-1) ?? today;
  const [draftId] = useState(() => record?.id ?? crypto.randomUUID());
  const [terms, setTerms] = useState<InvoiceTerms>(invoice);
  const [openBuyerAddress, setOpenBuyerAddress] = useState(false);
  const [editing, setEditing] = useState(record === null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [confirmation, setConfirmation] = useState<InvoiceRecord | null>(null);
  const [voidTarget, setVoidTarget] = useState<{ id: string; version: number } | null>(null);
  const [voidReason, setVoidReason] = useState("");
  const [voidError, setVoidError] = useState("");
  const [deliveries, setDeliveries] = useState<InvoiceEmailDeliveryRecord[]>(emailDeliveries);
  const [emailTarget, setEmailTarget] = useState<{
    documentKind: InvoiceEmailDocumentKind;
    documentNumber: string;
  } | null>(null);
  const canSendEmailNow = Boolean(
    canWriteInvoices &&
      record &&
      !voided &&
      shareToken &&
      actions.sendEmail &&
      emailTarget &&
      (emailTarget.documentKind === "credit_note" ? Boolean(creditNote) : Boolean(record.number)),
  );

  useEffect(() => {
    setDeliveries(emailDeliveries);
  }, [emailDeliveries]);

  useEffect(() => {
    if (emailTarget && !canSendEmailNow) setEmailTarget(null);
  }, [emailTarget, canSendEmailNow]);
  const [voidPending, setVoidPending] = useState(false);
  const [creditTarget, setCreditTarget] = useState<{ id: string; version: number } | null>(null);
  const [creditDate, setCreditDate] = useState(defaultCreditDate);
  const [creditReason, setCreditReason] = useState("");
  const [creditConfirmed, setCreditConfirmed] = useState(false);
  const [creditError, setCreditError] = useState("");
  const [creditPending, setCreditPending] = useState(false);
  const canIssueNow = Boolean(
    canWriteInvoices &&
      !locked &&
      record &&
      status === "draft" &&
      confirmation &&
      record.id === confirmation.id &&
      record.version === confirmation.version,
  );
  const canCreditNow = Boolean(
    canWriteInvoices &&
      record &&
      !voided &&
      !creditNote &&
      (status === "issued" || status === "paid") &&
      actions.issueCreditNote &&
      creditTarget &&
      record.id === creditTarget.id &&
      record.version === creditTarget.version,
  );
  const canVoidNow = Boolean(
    canWriteInvoices &&
      !locked &&
      record &&
      !voided &&
      !creditNote &&
      status === "issued" &&
      actions.voidInvoice &&
      voidTarget &&
      record.id === voidTarget.id &&
      record.version === voidTarget.version,
  );

  // Permanently clear confirmation state and consent if the underlying invoice changes status,
  // version, or lock eligibility so a delayed earlier snapshot can never reopen a stale dialog.
  useEffect(() => {
    if (confirmation && !canIssueNow) {
      setConfirmation(null);
    }
  }, [confirmation, canIssueNow]);
  useEffect(() => {
    if (creditTarget && !canCreditNow) {
      setCreditTarget(null);
      setCreditConfirmed(false);
      setCreditReason("");
      setCreditError("");
    }
  }, [creditTarget, canCreditNow]);
  const creditDateLocked = Boolean(lockDate && creditDate && isDateLocked(creditDate, lockDate));
  useEffect(() => {
    if (creditDateLocked && creditConfirmed) {
      setCreditConfirmed(false);
    }
  }, [creditDateLocked, creditConfirmed]);
  useEffect(() => {
    if (voidTarget && !canVoidNow) {
      setVoidTarget(null);
      setVoidReason("");
      setVoidError("");
    }
  }, [voidTarget, canVoidNow]);
  const currency = invoiceCurrency(invoice);
  const draftCurrency = invoiceCurrency(terms);
  const amount = parseMoney(invoice.amount, currency);
  const vatEligibleForDraftDate = shell
    ? canRecordVatOn(shell.company, terms.issueDate, shell.capabilities.role)
    : vatRates.length > 0;
  const draftHasTaxLines = invoiceSections(terms).some((section) =>
    section.lines.some((line) => Boolean(line.tax)),
  );
  function removeVatFromAllLines() {
    update({
      sections: invoiceSections(terms).map((section) => ({
        ...section,
        lines: section.lines.map(({ tax: _removed, ...rest }) => rest),
      })),
    });
  }

  function update(patch: Partial<InvoiceTerms>) {
    setTerms((current) => ({ ...current, ...patch }));
    setError("");
    setMessage("");
  }

  async function save() {
    setPending(true);
    try {
      const validated = validateInvoiceTerms(terms);
      const result = await actions.saveDraft(draftId, record?.version ?? null, validated);
      if ("error" in result) {
        setError(result.error);
        setConflict(Boolean(result.conflict));
        return;
      }
      setTerms(result.data.invoice);
      setError("");
      setMessage(t("invoices.draftSaved"));
      setEditing(false);
      onSaved(result.data);
    } catch (reason) {
      setError(invoiceValidationMessage(reason, t("invoices.draftSaveFailed")));
    } finally {
      setPending(false);
    }
  }

  function reviewIssue(event: MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    try {
      validateInvoiceForIssue(invoice);
      if (record) setConfirmation(record);
    } catch (reason) {
      setOpenBuyerAddress(
        Boolean(invoice.customer && (!invoice.buyer || missingBillingAddressField(invoice.buyer))),
      );
      setTerms(invoice);
      setEditing(true);
      setMessage("");
      setError(invoiceValidationMessage(reason, t("invoices.checkBillingDetails")));
    }
  }

  function selectCustomer(customer: BillingCustomer) {
    update({ buyer: customer, customer: customer.name });
  }

  function cancelEdits() {
    if (!record) {
      onCancelNew();
      return;
    }
    setTerms(invoice);
    setEditing(false);
    setError("");
  }

  return (
    <div className="min-w-0">
      <header className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1>{invoiceNumber}</h1>
            <InvoiceStatus status={status} />
          </div>
          <p className="mt-1 text-body text-muted-foreground">{invoice.customer}</p>
          {invoice.payment && record ? (
            <ButtonLink
              href={`/app/companies/${record.companyId}/transactions?item=${encodeURIComponent(invoice.payment.lineId)}`}
              variant="ghost"
              size="sm"
              className="mt-2 -ml-2"
            >
              {t("invoices.viewPaymentTransaction")}
            </ButtonLink>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canWriteInvoices && editing && status === "draft" ? (
            <>
              <Button disabled={pending} onClick={cancelEdits}>
                {t("invoices.cancelEdits")}
              </Button>
              <Button type="submit" form={EDIT_FORM_ID} variant="primary" loading={pending}>
                {t("invoices.saveDraft")}
              </Button>
            </>
          ) : canWriteInvoices && status === "draft" ? (
            <>
              <Button
                leadingIcon={<Pencil />}
                onClick={() => {
                  setOpenBuyerAddress(false);
                  setTerms(invoice);
                  setEditing(true);
                }}
              >
                {t("invoices.editDraft")}
              </Button>
              <Button
                variant="primary"
                leadingIcon={<Send />}
                disabled={locked}
                onClick={reviewIssue}
              >
                {t("invoices.reviewAndIssue")}
              </Button>
            </>
          ) : (
            <div className="text-right">
              <p className="text-caption text-muted-foreground">{t("invoices.total")}</p>
              <p className="text-title font-medium tracking-[-0.02em] tabular-nums">
                <MoneyAmount value={amount} />
              </p>
            </div>
          )}
        </div>
      </header>

      {message ? <Feedback title={message} tone="success" className="mb-6" /> : null}
      {locked && lockDate && status === "draft" ? (
        <Feedback
          title={t("company.lockDateBannerTitle", { date: formatDate(lockDate) })}
          tone="info"
          className="mb-6"
        >
          <p>{t("company.lockDateBannerDraftInvoiceBody", { date: formatDate(lockDate) })}</p>
        </Feedback>
      ) : null}
      {locked && lockDate && status === "issued" && !creditNote ? (
        <Feedback
          title={t("company.lockDateBannerTitle", { date: formatDate(lockDate) })}
          tone="info"
          className="mb-6"
        >
          <p>{t("company.lockDateBannerIssuedInvoiceBody", { date: formatDate(lockDate) })}</p>
        </Feedback>
      ) : null}
      {voided ? (
        <Feedback title={t("invoices.voidedBannerTitle")} tone="warning" className="mb-6">
          <p>{voided.reason}</p>
          <p className="mt-1 text-caption">
            {t("invoices.voidedBannerMeta", {
              date: formatDate(voided.voidedAt.slice(0, 10)),
              name: voided.voidedByName,
            })}
          </p>
        </Feedback>
      ) : null}
      {creditNote ? (
        <Feedback
          title={t("invoices.creditNoteBannerTitle", { number: creditNote.number })}
          tone="info"
          className="mb-6"
        >
          <p>{creditNote.reason}</p>
          <p className="mt-1 text-caption">
            {t("invoices.creditNoteBannerMeta", {
              date: formatDate(creditNote.issueDate),
              name: creditNote.issuedByName,
            })}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            {canWriteInvoices && actions.sendEmail && record ? (
              <Button
                variant="primary"
                size="sm"
                leadingIcon={<Mail />}
                onClick={() =>
                  setEmailTarget({
                    documentKind: "credit_note",
                    documentNumber: creditNote.number,
                  })
                }
              >
                {t("invoices.sendCreditNoteByEmail")}
              </Button>
            ) : null}
            <ButtonLink
              href={publicCreditNotePath(creditNote.shareToken)}
              target="_blank"
              rel="noopener noreferrer"
              size="sm"
              leadingIcon={<ExternalLink />}
            >
              {t("invoices.openCreditNote")}
            </ButtonLink>
            <a
              href={publicCreditNotePdfPath(creditNote.shareToken)}
              download
              className={cn(buttonVariants({ size: "sm" }), "no-underline")}
            >
              <Download aria-hidden="true" />
              <span>{t("invoices.downloadPdf")}</span>
            </a>
            <Button
              size="sm"
              leadingIcon={<Copy />}
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(
                    new URL(publicCreditNotePath(creditNote.shareToken), location.origin).href,
                  );
                  setMessage(t("invoices.creditNoteLinkCopied"));
                } catch {
                  setError(t("invoices.copyLinkFailed"));
                }
              }}
            >
              {t("invoices.copyCreditNoteLink")}
            </Button>
          </div>
        </Feedback>
      ) : null}

      {canWriteInvoices && editing && status === "draft" ? (
        <form
          id={EDIT_FORM_ID}
          className="grid min-w-0 items-start gap-6 xl:grid-cols-[minmax(0,1fr)_320px]"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <fieldset disabled={pending} className="m-0 grid min-w-0 gap-6 border-0 p-0">
            {!vatEligibleForDraftDate && draftHasTaxLines ? (
              <Feedback tone="warning" title={t("invoices.vatIneligibleDraftTitle")}>
                <p className="mb-2">{t("invoices.vatIneligibleDraftBody")}</p>
                <Button type="button" size="sm" variant="secondary" onClick={removeVatFromAllLines}>
                  {t("invoices.removeVatFromAllLines")}
                </Button>
              </Feedback>
            ) : null}
            <InvoiceLinesEditor
              currency={draftCurrency}
              sections={invoiceSections(terms)}
              vatRates={vatEligibleForDraftDate ? vatRates : []}
              vatEligible={vatEligibleForDraftDate}
              onChange={(sections) => update({ sections })}
            />
          </fieldset>

          <fieldset disabled={pending} className="m-0 grid min-w-0 gap-4 border-0 p-0">
            {error ? (
              <Feedback title={t("invoices.checkTheInvoice")} tone="danger">
                {error}
              </Feedback>
            ) : null}

            <BuyerPicker
              openAddress={openBuyerAddress}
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
                const result = await actions.saveCustomer(customer);
                if ("error" in result) throw new Error(result.error);
                onCustomerSaved(result.data);
                selectCustomer(result.data);
                setOpenBuyerAddress(false);
              }}
            />

            <Card aria-labelledby="invoice-details-heading">
              <CardHeader>
                <CardTitle id="invoice-details-heading">{t("invoices.invoiceDetails")}</CardTitle>
              </CardHeader>
              <CardBody className="grid gap-4">
                <TextField
                  id="invoice-description"
                  label={t("invoices.description")}
                  required
                  value={terms.description.replace(/\r?\n|\r/g, " ")}
                  onChange={(event) => update({ description: event.currentTarget.value })}
                />
                <TextField
                  id="invoice-issue-date"
                  label={t("invoices.date")}
                  type="date"
                  required
                  value={terms.issueDate}
                  onChange={(event) => update({ issueDate: event.currentTarget.value })}
                />
                <TextField
                  id="invoice-due-date"
                  label={t("invoices.paymentDue")}
                  type="date"
                  required
                  value={terms.dueDate}
                  onChange={(event) => update({ dueDate: event.currentTarget.value })}
                />
                <div className="grid gap-1.5">
                  <label
                    htmlFor="invoice-currency"
                    className="text-body font-medium text-foreground"
                  >
                    {t("invoices.currency")}
                  </label>
                  <NativeSelect
                    id="invoice-currency"
                    value={draftCurrency}
                    onChange={(event) => {
                      const nextCurrency = event.currentTarget.value as Currency;
                      update({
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
              </CardBody>
            </Card>

            {record && !sameBillingParty(terms.seller, seller) ? (
              <Button onClick={() => update({ seller })}>{t("invoices.useCurrentSeller")} </Button>
            ) : null}
            <SellerEditor
              value={terms.seller ?? seller}
              onSave={(party) => update({ seller: party })}
            />
          </fieldset>
        </form>
      ) : (
        <div
          className={`grid min-w-0 items-start gap-6 ${shareToken || deliveries.length > 0 ? "lg:grid-cols-[minmax(0,1fr)_320px]" : "max-w-4xl"}`}
        >
          <Card as="article">
            <div className="border-b border-border bg-subtle/60 px-6 py-5">
              <div className="grid gap-5 sm:grid-cols-2">
                <div>
                  <p className="text-caption text-muted-foreground">{t("invoices.from")}</p>
                  {invoice.seller ? <SellerDetails value={invoice.seller} /> : <p>{companyName}</p>}
                </div>
                <div>
                  <p className="text-caption text-muted-foreground">{t("invoices.billTo")}</p>
                  {invoice.buyer ? (
                    <PartyDetails value={invoice.buyer} />
                  ) : (
                    <p>{invoice.customer}</p>
                  )}
                </div>
              </div>
              <dl className="m-0 mt-5 grid grid-cols-3 gap-4 border-t border-border/80 pt-4">
                <div>
                  <dt className="text-caption text-muted-foreground">{t("invoices.date")}</dt>
                  <dd className="m-0 mt-0.5 text-body font-medium text-foreground">
                    {formatDate(invoice.issueDate)}
                  </dd>
                </div>
                <div>
                  <dt className="text-caption text-muted-foreground">{t("invoices.paymentDue")}</dt>
                  <dd className="m-0 mt-0.5 text-body font-medium text-foreground">
                    {formatDate(invoice.dueDate)}
                  </dd>
                </div>
                <div>
                  <dt className="text-caption text-muted-foreground">{t("invoices.currency")}</dt>
                  <dd className="m-0 mt-0.5 text-body font-medium text-foreground">{currency}</dd>
                </div>
              </dl>
            </div>

            <div className="px-6 py-6">
              <h2 className="mb-5 whitespace-pre-line break-words text-section font-medium text-foreground">
                {invoice.description}
              </h2>
              <InvoiceLinesSummary terms={invoice} />
              <InvoicePaymentInstructions seller={invoice.seller} />
            </div>

            <div className="flex flex-wrap items-baseline justify-end gap-4 border-t border-border bg-subtle/40 px-6 py-4">
              <InvoiceTotalsBreakdown terms={invoice} />
            </div>
          </Card>

          {shareToken || deliveries.length > 0 ? (
            <aside className="grid min-w-0 gap-4">
              {shareToken ? (
                <Card>
                  <CardHeader>
                    <CardTitle>{t("invoices.shareInvoice")}</CardTitle>
                  </CardHeader>
                  <CardBody className="grid gap-3">
                    {canWriteInvoices && actions.sendEmail && record?.number ? (
                      <Button
                        variant="primary"
                        leadingIcon={<Mail />}
                        onClick={() =>
                          setEmailTarget({
                            documentKind: "invoice",
                            documentNumber: record.number as string,
                          })
                        }
                      >
                        {t("invoices.sendByEmail")}
                      </Button>
                    ) : null}
                    <ButtonLink
                      href={publicInvoicePath(shareToken)}
                      target="_blank"
                      rel="noopener noreferrer"
                      leadingIcon={<ExternalLink />}
                    >
                      {t("invoices.openInvoice")}
                    </ButtonLink>
                    <a
                      href={publicInvoicePdfPath(shareToken)}
                      download
                      className={cn(buttonVariants(), "no-underline")}
                    >
                      <Download aria-hidden="true" />
                      <span>{t("invoices.downloadPdf")}</span>
                    </a>
                    <Button
                      leadingIcon={<Copy />}
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(
                            new URL(publicInvoicePath(shareToken), location.origin).href,
                          );
                          setMessage(t("invoices.invoiceLinkCopied"));
                        } catch {
                          setError(t("invoices.copyLinkFailed"));
                        }
                      }}
                    >
                      {t("invoices.copyLink")}
                    </Button>
                    <p className="text-caption text-muted-foreground">
                      {t("invoices.sharingHelp")}{" "}
                    </p>
                    {canWriteInvoices &&
                    !creditNote &&
                    (status === "issued" || status === "paid") &&
                    record &&
                    (actions.issueCreditNote || (status === "issued" && actions.voidInvoice)) ? (
                      <div className="grid gap-1 border-t border-border pt-3">
                        {actions.issueCreditNote ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            leadingIcon={<FileMinus />}
                            className="w-full justify-start"
                            onClick={() => {
                              setCreditDate(defaultCreditDate);
                              setCreditReason("");
                              setCreditConfirmed(false);
                              setCreditError("");
                              setCreditTarget({ id: record.id, version: record.version });
                            }}
                          >
                            {t("invoices.issueCreditNote")}
                          </Button>
                        ) : null}
                        {status === "issued" && actions.voidInvoice && !locked ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            leadingIcon={<Ban />}
                            className="w-full justify-start text-destructive hover:text-destructive"
                            onClick={() => {
                              setVoidReason("");
                              setVoidError("");
                              setVoidTarget({ id: record.id, version: record.version });
                            }}
                          >
                            {t("invoices.voidInvoice")}
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </CardBody>
                </Card>
              ) : null}
              {deliveries.length > 0 ? (
                <Card>
                  <CardHeader>
                    <CardTitle>{t("invoices.emailHistory")}</CardTitle>
                  </CardHeader>
                  <CardBody className="grid gap-3">
                    <ul className="m-0 grid list-none gap-3 p-0">
                      {deliveries.map((delivery) => (
                        <li
                          key={delivery.id}
                          className="grid gap-1 border-b border-border/70 pb-3 last:border-b-0 last:pb-0"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="min-w-0 truncate text-caption font-medium text-foreground">
                              {delivery.documentNumber}
                            </span>
                            <Badge tone={delivery.status === "sent" ? "success" : "danger"}>
                              {delivery.status === "sent"
                                ? t("invoices.emailStatusSent")
                                : t("invoices.emailStatusFailed")}
                            </Badge>
                          </div>
                          <p className="m-0 break-all text-caption text-foreground">
                            {delivery.recipientEmail}
                          </p>
                          <p className="m-0 text-caption text-muted-foreground">
                            {delivery.sentByName
                              ? t("invoices.emailSentMeta", {
                                  date: formatDate(delivery.sentAt.slice(0, 10)),
                                  name: delivery.sentByName,
                                })
                              : formatDate(delivery.sentAt.slice(0, 10))}
                          </p>
                          {delivery.messageNote ? (
                            <p className="m-0 line-clamp-2 whitespace-pre-line break-words text-caption text-muted-foreground">
                              {delivery.messageNote}
                            </p>
                          ) : null}
                          {delivery.errorMessage ? (
                            <p className="m-0 break-words text-caption text-destructive">
                              {delivery.errorMessage}
                            </p>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  </CardBody>
                </Card>
              ) : null}
            </aside>
          ) : null}
        </div>
      )}

      {error && !editing ? (
        <Feedback title={t("invoices.updateFailed")} tone="danger" className="mt-4">
          {error}
        </Feedback>
      ) : null}
      {conflict ? (
        <Button className="mt-3" onClick={() => location.reload()}>
          {t("invoices.reloadSavedInvoice")}
        </Button>
      ) : null}
      {canIssueNow && confirmation ? (
        <InvoiceConfirmation
          companyName={companyName}
          terms={confirmation.invoice}
          onClose={() => setConfirmation(null)}
          onConfirm={() =>
            actions.issue(confirmation.id, confirmation.version, confirmation.invoice)
          }
          onConfirmed={(issued) => {
            setConfirmation(null);
            setMessage(t("invoices.invoiceIssued"));
            onSaved(issued);
          }}
        />
      ) : null}
      {canCreditNow && record && actions.issueCreditNote ? (
        <Dialog
          eyebrow={companyName}
          title={t("invoices.issueCreditNoteTitle", { number: record.number ?? "" })}
          onClose={() => {
            if (!creditPending) setCreditTarget(null);
          }}
        >
          <div className="grid gap-5 p-6">
            <p className="text-body text-muted-foreground">{t("invoices.issueCreditNoteHelp")}</p>
            <TextField
              id={`${creditNoteId}-date`}
              type="date"
              label={t("invoices.creditNoteDate")}
              min={minCreditDate}
              required
              disabled={creditPending}
              value={creditDate}
              onChange={(event) => {
                setCreditDate(event.currentTarget.value);
                setCreditError("");
              }}
            />
            <div className="grid gap-1.5">
              <label htmlFor={`${creditNoteId}-reason`} className="text-body font-medium">
                {t("invoices.creditNoteReason")}
              </label>
              <Textarea
                id={`${creditNoteId}-reason`}
                required
                maxLength={MAX_REVERSAL_REASON_LENGTH}
                placeholder={t("invoices.creditNoteReasonPlaceholder")}
                value={creditReason}
                disabled={creditPending}
                onChange={(event) => {
                  setCreditReason(event.currentTarget.value);
                  setCreditError("");
                }}
              />
            </div>
            <label htmlFor={`${creditNoteId}-confirm`} className="flex items-start gap-2 text-body">
              <input
                id={`${creditNoteId}-confirm`}
                type="checkbox"
                className="mt-1 accent-foreground"
                checked={creditConfirmed}
                disabled={creditPending || creditDateLocked}
                onChange={(event) => setCreditConfirmed(event.currentTarget.checked)}
              />
              {t("invoices.creditNoteConsent", {
                number: record.number ?? "",
                companyName,
              })}
            </label>
            {creditDateLocked ? (
              <Feedback
                tone="warning"
                title={t("company.lockDateBannerTitle", { date: formatDate(lockDate ?? "") })}
              />
            ) : null}
            {creditError ? (
              <Feedback tone="danger" title={t("invoices.creditNoteFailed")}>
                <p>{creditError}</p>
              </Feedback>
            ) : null}
            <div className="flex flex-wrap justify-end gap-2">
              <Button onClick={() => setCreditTarget(null)} disabled={creditPending}>
                {t("invoices.cancel")}
              </Button>
              <Button
                variant="primary"
                leadingIcon={<FileMinus />}
                loading={creditPending}
                disabled={
                  !canCreditNow ||
                  !creditConfirmed ||
                  !creditReason.trim() ||
                  !creditDate ||
                  creditDateLocked
                }
                onClick={async () => {
                  const trimmed = creditReason.trim();
                  if (
                    !canCreditNow ||
                    !trimmed ||
                    !creditDate ||
                    !creditConfirmed ||
                    creditPending ||
                    creditDateLocked
                  )
                    return;
                  if (!actions.issueCreditNote) return;
                  setCreditPending(true);
                  setCreditError("");
                  try {
                    const result = await actions.issueCreditNote(record.id, record.version, {
                      issueDate: creditDate,
                      reason: trimmed,
                    });
                    if ("error" in result) {
                      setCreditError(result.error);
                    } else {
                      setCreditTarget(null);
                      setMessage(t("invoices.creditNoteIssued"));
                      onSaved(result.data);
                    }
                  } catch {
                    setCreditError(t("invoices.creditNoteFailed"));
                  } finally {
                    setCreditPending(false);
                  }
                }}
              >
                {t("invoices.confirmCreditNote")}
              </Button>
            </div>
          </div>
        </Dialog>
      ) : null}
      {canSendEmailNow && emailTarget && record && actions.sendEmail ? (
        <SendInvoiceEmailDialog
          key={`${emailTarget.documentKind}-${emailTarget.documentNumber}`}
          companyName={companyName}
          invoiceId={record.id}
          documentKind={emailTarget.documentKind}
          documentNumber={emailTarget.documentNumber}
          defaultRecipient={invoice.buyer?.email ?? ""}
          emailConfigured={emailConfigured}
          onSend={actions.sendEmail}
          onDelivered={(delivery, succeeded) => {
            setDeliveries((current) => [
              delivery,
              ...current.filter((item) => item.id !== delivery.id),
            ]);
            if (succeeded) {
              setError("");
              setMessage(
                delivery.documentKind === "credit_note"
                  ? t("invoices.creditNoteEmailSent", { email: delivery.recipientEmail })
                  : t("invoices.invoiceEmailSent", { email: delivery.recipientEmail }),
              );
            }
          }}
          onClose={() => setEmailTarget(null)}
        />
      ) : null}
      {canVoidNow && record && actions.voidInvoice ? (
        <Dialog
          eyebrow={companyName}
          title={t("invoices.voidInvoiceTitle", { number: record.number ?? "" })}
          onClose={() => {
            if (!voidPending) setVoidTarget(null);
          }}
        >
          <div className="grid gap-5 p-6">
            <p className="text-body text-muted-foreground">{t("invoices.voidInvoiceHelp")}</p>
            <div className="grid gap-1.5">
              <label htmlFor={voidReasonId} className="text-body font-medium">
                {t("invoices.voidReason")}
              </label>
              <Textarea
                id={voidReasonId}
                required
                maxLength={MAX_REVERSAL_REASON_LENGTH}
                placeholder={t("invoices.voidReasonPlaceholder")}
                value={voidReason}
                disabled={voidPending}
                onChange={(event) => setVoidReason(event.currentTarget.value)}
              />
            </div>
            {voidError ? (
              <Feedback tone="danger" title={t("invoices.voidFailed")}>
                <p>{voidError}</p>
              </Feedback>
            ) : null}
            <div className="flex flex-wrap justify-end gap-2">
              <Button onClick={() => setVoidTarget(null)} disabled={voidPending}>
                {t("invoices.keepInvoice")}
              </Button>
              <Button
                variant="danger"
                leadingIcon={<Ban />}
                loading={voidPending}
                disabled={!canVoidNow || !voidReason.trim()}
                onClick={async () => {
                  const trimmed = voidReason.trim();
                  if (!canVoidNow || !trimmed || voidPending || !actions.voidInvoice) return;
                  setVoidPending(true);
                  setVoidError("");
                  try {
                    const result = await actions.voidInvoice(record.id, record.version, trimmed);
                    if ("error" in result) {
                      setVoidError(result.error);
                    } else {
                      setVoidTarget(null);
                      setMessage(t("invoices.invoiceVoided"));
                      onSaved(result.data);
                    }
                  } catch {
                    setVoidError(t("invoices.voidFailed"));
                  } finally {
                    setVoidPending(false);
                  }
                }}
              >
                {t("invoices.confirmVoid")}
              </Button>
            </div>
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}

function emptyInvoice(
  seller: BillingParty,
  defaultVatRate?: TaxRate,
  currency: InvoiceTerms["currency"] = "GBP",
): InvoiceTerms {
  const date = new Date().toISOString().slice(0, 10);
  const zero = moneyDecimal(createMoney(0n, currency));
  return {
    customer: "",
    description: "",
    amount: zero,
    currency,
    issueDate: date,
    dueDate: invoiceDueDate(date, seller.paymentTermsDays),
    seller,
    sections: [
      {
        id: "new-section",
        title: t("invoices.services"),
        lines: [
          {
            id: "new-line",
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
