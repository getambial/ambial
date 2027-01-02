"use client";

import { Mail } from "lucide-react";
import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Feedback } from "@/components/ui/feedback";
import { TextField } from "@/components/ui/text-field";
import { Textarea } from "@/components/ui/textarea";
import { t } from "@/i18n";
import type { InvoiceEmailDeliveryRecord, InvoiceEmailDocumentKind } from "@/lib/invoices";
import type { SendInvoiceEmailResult } from "./invoice-actions";

const SIMPLE_EMAIL_PATTERN = /^[^\s@<>",;\\]+@[^\s@<>",;\\]+\.[^\s@<>",;\\]{2,}$/;
const MAX_NOTE_LENGTH = 2000;

export function SendInvoiceEmailDialog({
  companyName,
  invoiceId,
  documentKind,
  documentNumber,
  defaultRecipient,
  emailConfigured,
  onSend,
  onDelivered,
  onClose,
}: {
  companyName: string;
  invoiceId: string;
  documentKind: InvoiceEmailDocumentKind;
  documentNumber: string;
  defaultRecipient: string;
  emailConfigured: boolean;
  onSend: (input: {
    invoiceId: string;
    documentKind: InvoiceEmailDocumentKind;
    recipientEmail: string;
    note?: string;
  }) => Promise<SendInvoiceEmailResult>;
  onDelivered: (delivery: InvoiceEmailDeliveryRecord, succeeded: boolean) => void;
  onClose: () => void;
}) {
  const recipientId = useId();
  const noteId = useId();
  const [recipientEmail, setRecipientEmail] = useState(defaultRecipient);
  const [note, setNote] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  const title =
    documentKind === "credit_note"
      ? t("invoices.sendCreditNoteEmailTitle", { number: documentNumber })
      : t("invoices.sendInvoiceEmailTitle", { number: documentNumber });

  async function handleSubmit() {
    if (pending || !emailConfigured) return;
    const trimmedEmail = recipientEmail.trim();
    if (!trimmedEmail || trimmedEmail.length > 320 || !SIMPLE_EMAIL_PATTERN.test(trimmedEmail)) {
      setError(t("invoices.emailRecipientInvalid"));
      return;
    }
    const trimmedNote = note.trim();
    if (trimmedNote.length > MAX_NOTE_LENGTH) {
      setError(t("invoices.emailNoteTooLong"));
      return;
    }

    setPending(true);
    setError("");
    try {
      const result = await onSend({
        invoiceId,
        documentKind,
        recipientEmail: trimmedEmail,
        ...(trimmedNote ? { note: trimmedNote } : {}),
      });
      if ("error" in result) {
        if (result.delivery) onDelivered(result.delivery, false);
        setError(result.error);
        return;
      }
      onDelivered(result.data, true);
      onClose();
    } catch {
      setError(t("invoices.emailSendFailed"));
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
      <form
        className="grid gap-4 p-6"
        onSubmit={(event) => {
          event.preventDefault();
          void handleSubmit();
        }}
      >
        <p className="text-body text-muted-foreground">
          {t("invoices.sendEmailHelp", { number: documentNumber })}
        </p>
        {!emailConfigured ? (
          <Feedback tone="info" title={t("invoices.emailNotConfiguredTitle")}>
            <p>{t("invoices.emailNotConfiguredBody")}</p>
          </Feedback>
        ) : null}
        {error ? (
          <Feedback tone="danger" title={t("invoices.emailCouldNotBeSent")}>
            <p>{error}</p>
          </Feedback>
        ) : null}
        <TextField
          id={recipientId}
          type="email"
          label={t("invoices.recipientEmail")}
          placeholder={t("invoices.recipientEmailPlaceholder")}
          required
          disabled={!emailConfigured || pending}
          value={recipientEmail}
          onChange={(event) => {
            setRecipientEmail(event.currentTarget.value);
            if (error) setError("");
          }}
        />
        <div className="grid gap-1.5">
          <label htmlFor={noteId} className="text-body font-medium text-foreground">
            {t("invoices.personalNote")}
          </label>
          <Textarea
            id={noteId}
            rows={4}
            maxLength={MAX_NOTE_LENGTH}
            disabled={!emailConfigured || pending}
            placeholder={t("invoices.personalNotePlaceholder")}
            value={note}
            onChange={(event) => {
              setNote(event.currentTarget.value);
              if (error) setError("");
            }}
          />
        </div>
        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <Button variant="secondary" disabled={pending} onClick={onClose}>
            {t("invoices.cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            leadingIcon={<Mail />}
            loading={pending}
            disabled={!emailConfigured || pending}
          >
            {pending ? t("invoices.sendingEmail") : t("invoices.sendEmailAction")}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
