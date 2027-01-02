// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { InvoiceEmailDeliveryRecord } from "@/lib/invoices";
import { SendInvoiceEmailDialog } from "./send-invoice-email-dialog";

afterEach(() => {
  cleanup();
});

describe("SendInvoiceEmailDialog client invariants", () => {
  it("blocks sending when email transport is unconfigured", () => {
    const onSend = vi.fn();
    render(
      <SendInvoiceEmailDialog
        companyName="Northbridge Studio Ltd"
        invoiceId="inv-1"
        documentKind="invoice"
        documentNumber="INV-0001"
        defaultRecipient="ap@harbour.test"
        emailConfigured={false}
        onSend={onSend}
        onDelivered={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const submit = screen.getByRole("button", { name: "Send email" });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Email sending is not configured")).toBeTruthy();
    fireEvent.click(submit);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("blocks invalid recipient addresses before calling the server action", () => {
    const onSend = vi.fn();
    render(
      <SendInvoiceEmailDialog
        companyName="Northbridge Studio Ltd"
        invoiceId="inv-1"
        documentKind="invoice"
        documentNumber="INV-0001"
        defaultRecipient="not-an-email"
        emailConfigured
        onSend={onSend}
        onDelivered={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const form = screen.getByRole("button", { name: "Send email" }).closest("form");
    if (!form) throw new Error("Expected form element");
    fireEvent.submit(form);
    expect(screen.getByText("Enter a valid recipient email address.")).toBeTruthy();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("keeps the dialog open and forwards failed delivery records when the provider rejects sending", async () => {
    const failedDelivery: InvoiceEmailDeliveryRecord = {
      id: "del-1",
      invoiceId: "inv-1",
      creditNoteId: null,
      documentKind: "invoice",
      documentNumber: "INV-0001",
      recipientEmail: "ap@harbour.test",
      subject: "Invoice INV-0001 from Northbridge Studio Ltd",
      messageNote: null,
      status: "failed",
      provider: "smtp",
      errorMessage: "SMTP connection refused",
      sentByName: "Founder",
      sentAt: "2026-04-10T10:00:00.000Z",
    };
    const onSend = vi.fn().mockResolvedValue({
      error: "SMTP connection refused",
      delivery: failedDelivery,
    });
    const onDelivered = vi.fn();
    const onClose = vi.fn();

    render(
      <SendInvoiceEmailDialog
        companyName="Northbridge Studio Ltd"
        invoiceId="inv-1"
        documentKind="invoice"
        documentNumber="INV-0001"
        defaultRecipient="ap@harbour.test"
        emailConfigured
        onSend={onSend}
        onDelivered={onDelivered}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Send email" }));

    await waitFor(() => {
      expect(screen.getByText("SMTP connection refused")).toBeTruthy();
    });
    expect(onDelivered).toHaveBeenCalledWith(failedDelivery, false);
    expect(onClose).not.toHaveBeenCalled();
  });
});
