import "server-only";

import nodemailer from "nodemailer";
import {
  type EmailProviderKind,
  hasHeaderControlChars,
  normalizeEmailAddress,
  type ResendEmailConfig,
  resolveEmailConfig,
  type SmtpEmailConfig,
  stripControlChars,
} from "./config";

const RESEND_API_URL = "https://api.resend.com/emails";
const EMAIL_SEND_TIMEOUT_MS = 15_000;
const SMTP_CONNECT_TIMEOUT_MS = 10_000;

export type EmailAttachment = {
  filename: string;
  content: Buffer;
  contentType: "application/pdf";
};

export type EmailMessage = {
  to: string;
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  attachments?: EmailAttachment[];
};

export type EmailSendResult = {
  provider: EmailProviderKind;
  messageId: string | null;
};

export type EmailTransport = {
  readonly provider: EmailProviderKind;
  send(message: EmailMessage): Promise<EmailSendResult>;
};

export class EmailTransportError extends Error {
  readonly code: "not-configured" | "invalid-message" | "provider-error";

  constructor(code: EmailTransportError["code"], message: string) {
    super(message);
    this.name = "EmailTransportError";
    this.code = code;
  }
}

export function sanitizeAttachmentFilename(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^\.+|\.+$/g, "");
  return cleaned || "document.pdf";
}

export function validateEmailMessage(message: EmailMessage): EmailMessage {
  const to = normalizeEmailAddress(message.to);
  if (!to) {
    throw new EmailTransportError("invalid-message", "Enter a valid recipient email address.");
  }

  let replyTo: string | undefined;
  if (message.replyTo?.trim()) {
    const normalizedReplyTo = normalizeEmailAddress(message.replyTo);
    if (!normalizedReplyTo) {
      throw new EmailTransportError("invalid-message", "The reply-to email address is invalid.");
    }
    replyTo = normalizedReplyTo;
  }

  const subject = message.subject.trim();
  if (!subject || subject.length > 300 || hasHeaderControlChars(subject)) {
    throw new EmailTransportError("invalid-message", "The email subject is invalid.");
  }

  const attachments = message.attachments?.map((attachment) => ({
    ...attachment,
    filename: sanitizeAttachmentFilename(attachment.filename),
  }));

  return {
    to,
    ...(replyTo ? { replyTo } : {}),
    subject,
    html: message.html,
    text: message.text,
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
  };
}

export function sanitizeProviderError(error: unknown): string {
  if (error instanceof EmailTransportError) return error.message.slice(0, 300);
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const cleaned = stripControlChars(raw).replace(/\s+/g, " ").trim();
  if (!cleaned) return "Email delivery failed.";
  return cleaned.slice(0, 300);
}

export function createResendTransport(
  config: Pick<ResendEmailConfig, "from" | "apiKey">,
  fetchImpl: typeof fetch = fetch,
): EmailTransport {
  return {
    provider: "resend",
    async send(rawMessage: EmailMessage): Promise<EmailSendResult> {
      const message = validateEmailMessage(rawMessage);
      const response = await fetchImpl(RESEND_API_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: config.from,
          to: [message.to],
          ...(message.replyTo ? { reply_to: message.replyTo } : {}),
          subject: message.subject,
          html: message.html,
          text: message.text,
          ...(message.attachments?.length
            ? {
                attachments: message.attachments.map((item) => ({
                  filename: item.filename,
                  content: item.content.toString("base64"),
                })),
              }
            : {}),
        }),
        signal: AbortSignal.timeout(EMAIL_SEND_TIMEOUT_MS),
      });

      const body = (await response.json().catch(() => null)) as {
        id?: unknown;
        message?: unknown;
        error?: { message?: unknown };
      } | null;

      if (!response.ok) {
        const providerDetail =
          typeof body?.message === "string"
            ? body.message
            : typeof body?.error?.message === "string"
              ? body.error.message
              : `HTTP ${response.status}`;
        throw new EmailTransportError(
          "provider-error",
          sanitizeProviderError(new Error(`Resend rejected the message: ${providerDetail}`)),
        );
      }

      return {
        provider: "resend",
        messageId: typeof body?.id === "string" && body.id.trim() ? body.id.trim() : null,
      };
    },
  };
}

export function createSmtpTransport(
  config: Pick<SmtpEmailConfig, "from" | "host" | "port" | "secure" | "user" | "pass">,
): EmailTransport {
  return {
    provider: "smtp",
    async send(rawMessage: EmailMessage): Promise<EmailSendResult> {
      const message = validateEmailMessage(rawMessage);
      const transporter = nodemailer.createTransport({
        host: config.host,
        port: config.port,
        secure: config.secure,
        ...(config.user ? { auth: { user: config.user, pass: config.pass ?? "" } } : {}),
        connectionTimeout: SMTP_CONNECT_TIMEOUT_MS,
        greetingTimeout: SMTP_CONNECT_TIMEOUT_MS,
        socketTimeout: EMAIL_SEND_TIMEOUT_MS,
      });
      try {
        const info = await transporter.sendMail({
          from: config.from,
          to: message.to,
          ...(message.replyTo ? { replyTo: message.replyTo } : {}),
          subject: message.subject,
          html: message.html,
          text: message.text,
          attachments: message.attachments?.map((item) => ({
            filename: item.filename,
            content: item.content,
            contentType: item.contentType,
          })),
        });
        return {
          provider: "smtp",
          messageId:
            typeof info.messageId === "string" && info.messageId.trim()
              ? info.messageId.trim()
              : null,
        };
      } catch (error) {
        throw new EmailTransportError("provider-error", sanitizeProviderError(error));
      } finally {
        transporter.close();
      }
    },
  };
}

export function createEmailTransportFromEnv(
  env: Record<string, string | undefined> = process.env,
): EmailTransport {
  const config = resolveEmailConfig(env);
  if (!config.configured) {
    throw new EmailTransportError(
      "not-configured",
      "Email sending is not configured on this server.",
    );
  }
  return config.provider === "resend" ? createResendTransport(config) : createSmtpTransport(config);
}
