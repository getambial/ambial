import "server-only";

import { getDatabase } from "@/server/database";
import {
  invoiceEmailDeliveryStore,
  type SendInvoiceDocumentInput,
  type SendInvoiceDocumentOptions,
} from "./delivery-store";

export {
  renderChangeEmailConfirmationEmail,
  renderEmailVerificationEmail,
  renderPasswordResetEmail,
} from "./auth-templates";
export {
  EMAIL_THEME,
  type EmailBlock,
  type EmailDetailRow,
  type EmailTemplateSpec,
  type RenderedEmailContent,
  renderEmail,
} from "./base-template";
export { type EmailAvailability, type EmailProviderKind, getEmailAvailability } from "./config";
export {
  InvoiceEmailError,
  type SendInvoiceDocumentInput,
  type SendInvoiceDocumentOptions,
  type SendInvoiceDocumentOutcome,
} from "./delivery-store";
export {
  createEmailTransportFromEnv,
  type EmailMessage,
  type EmailSendResult,
  type EmailTransport,
  EmailTransportError,
  sanitizeProviderError,
} from "./transport";

export function listInvoiceEmailDeliveries(userId: string, companyId: string, invoiceId: string) {
  return invoiceEmailDeliveryStore(getDatabase()).listForInvoice(userId, companyId, invoiceId);
}

export function sendInvoiceDocumentEmail(
  userId: string,
  companyId: string,
  input: SendInvoiceDocumentInput,
  options?: SendInvoiceDocumentOptions,
) {
  return invoiceEmailDeliveryStore(getDatabase()).sendInvoiceDocument(
    userId,
    companyId,
    input,
    options,
  );
}
