"use client";

import { t } from "@/i18n";
import { rich } from "@/i18n/rich";

import { invoiceCurrency } from "@ambial/core/invoices";
import { parseMoney } from "@ambial/core/money";
import { useState } from "react";

import { MoneyAmount } from "@/components/money/money-amount";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Feedback } from "@/components/ui/feedback";
import { SummaryList } from "@/components/ui/summary-list";
import { formatDate } from "@/lib/format";
import type { InvoiceTerms } from "@ambial/core/invoices";
import type { InvoiceRecord } from "@/lib/invoices";
import type { InvoiceActionResult } from "./invoice-actions";
import { PartyDetails } from "./billing-parties";
import { InvoicePaymentInstructions, SellerDetails } from "./billing-party-details";
import { InvoiceLinesSummary, InvoiceTotalsBreakdown } from "./invoice-lines-summary";

export function InvoiceConfirmation({
  companyName,
  terms: currentTerms,
  onClose,
  onConfirm,
  onConfirmed,
}: {
  companyName: string;
  terms: InvoiceTerms;
  onClose: () => void;
  onConfirm: () => Promise<InvoiceActionResult<InvoiceRecord>>;
  onConfirmed: (record: InvoiceRecord) => void;
}) {
  const [terms] = useState(currentTerms);
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [pending, setPending] = useState(false);
  const currency = invoiceCurrency(terms);
  async function confirm() {
    setPending(true);
    try {
      const result = await onConfirm();
      if ("error" in result) {
        setError(result.error);
        setConflict(Boolean(result.conflict));
      } else onConfirmed(result.data);
    } catch {
      setError(t("invoices.issueFailed"));
    } finally {
      setPending(false);
    }
  }
  return (
    <Dialog
      eyebrow={companyName}
      title={t("invoices.issueTitle")}
      onClose={() => {
        if (!pending) onClose();
      }}
    >
      <div className="grid gap-5 p-6">
        <p>
          {rich("invoices.issueSummary", {
            amount: <MoneyAmount value={parseMoney(terms.amount, currency)} />,
            customer: terms.customer,
            companyName,
          })}
        </p>
        <SummaryList
          items={[
            ...(terms.buyer && terms.seller
              ? [
                  { label: t("invoices.billTo"), value: <PartyDetails value={terms.buyer} /> },
                  { label: t("invoices.from"), value: <SellerDetails value={terms.seller} /> },
                ]
              : []),
            {
              label: t("invoices.description"),
              value: <span className="whitespace-pre-line break-words">{terms.description}</span>,
            },
            {
              label: t("invoices.invoiceAmount"),
              value: <MoneyAmount value={parseMoney(terms.amount, currency)} />,
            },
            { label: t("invoices.date"), value: formatDate(terms.issueDate) },
            { label: t("invoices.paymentDue"), value: formatDate(terms.dueDate) },
          ]}
        />
        <InvoiceLinesSummary terms={terms} />
        <div className="flex justify-end border-t border-border pt-3">
          <InvoiceTotalsBreakdown terms={terms} />
        </div>
        <InvoicePaymentInstructions seller={terms.seller} />
        <label className="flex cursor-pointer items-start gap-3 rounded-md bg-subtle p-4">
          <input
            type="checkbox"
            className="mt-1 size-4 accent-foreground"
            checked={checked}
            onChange={(event) => setChecked(event.currentTarget.checked)}
          />
          <span>{t("invoices.reviewAcknowledgement")}</span>
        </label>
        {error ? (
          <Feedback tone="danger" title={t("invoices.changeSaveFailed")}>
            {error}
          </Feedback>
        ) : null}
        {conflict ? (
          <Button onClick={() => location.reload()}>{t("invoices.reloadSavedInvoice")}</Button>
        ) : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button disabled={pending} onClick={onClose}>
            {t("invoices.keepReviewing")}
          </Button>
          <Button
            variant="primary"
            disabled={!checked}
            loading={pending}
            onClick={() => void confirm()}
          >
            {t("invoices.issueInvoice")}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
