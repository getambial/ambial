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

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function redactSecrets(text: string, secretValues: readonly (string | undefined)[] = []): string {
  let scrubbed = text;
  const literals = new Set<string>();
  for (const raw of secretValues) {
    if (!raw) continue;
    const trimmed = raw.trim();
    if (trimmed.length >= 3) {
      literals.add(trimmed);
      literals.add(encodeURIComponent(trimmed));
      literals.add(Buffer.from(trimmed, "utf8").toString("base64"));
    }
  }
  for (const literal of [...literals].sort((a, b) => b.length - a.length)) {
    scrubbed = scrubbed.replace(new RegExp(escapeRegExp(literal), "gi"), "[redacted]");
  }
  return scrubbed
    .replace(/\b(Bearer|Basic|PLAIN|LOGIN)\s+[A-Za-z0-9._~+/=-]{6,}\b/gi, "$1 [redacted]")
    .replace(/\bre_[A-Za-z0-9_]{8,}\b/g, "[redacted]")
    .replace(/\b(?:smtps?|https?):\/\/[^\s"'<>]+/gi, "[redacted]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, "[redacted]");
}

function classifyNetworkOrAuthError(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const err = error as {
    name?: unknown;
    code?: unknown;
    responseCode?: unknown;
    message?: unknown;
  };
  const name = typeof err.name === "string" ? err.name : "";
  const code = typeof err.code === "string" ? err.code.toUpperCase() : "";
  const responseCode = typeof err.responseCode === "number" ? err.responseCode : null;
  const msg = typeof err.message === "string" ? err.message : "";

  if (
    name === "TimeoutError" ||
    name === "AbortError" ||
    code === "ETIMEDOUT" ||
    code === "ESOCKET" ||
    /timed?\s*out/i.test(msg)
  ) {
    return "The email server timed out. Please try again.";
  }

  if (code === "EAUTH" || responseCode === 535 || responseCode === 534) {
    return "Email server authentication failed. Check the server email configuration.";
  }

  if (
    code === "ECONNECTION" ||
    code === "ECONNREFUSED" ||
    code === "ENOTFOUND" ||
    code === "EAI_AGAIN" ||
    code === "EHOSTUNREACH" ||
    code === "ECONNRESET" ||
    code.startsWith("CERT_") ||
    code.startsWith("ERR_TLS") ||
    code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
    code === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
    /fetch failed|getaddrinfo|ECONNREFUSED|ENOTFOUND|certificate/i.test(msg)
  ) {
    return "Could not connect to the email server. Check the server email configuration.";
  }

  return null;
}

export function sanitizeProviderError(
  error: unknown,
  secretValues: readonly (string | undefined)[] = [],
): string {
  const classified = classifyNetworkOrAuthError(error);
  if (classified) return classified;

  const raw = error instanceof Error ? error.message : String(error ?? "");
  const cleaned = redactSecrets(stripControlChars(raw).replace(/\s+/g, " ").trim(), secretValues);
  if (!cleaned) return "Email delivery failed.";
  return cleaned.slice(0, 300);
}

export function createResendTransport(
  config: Pick<ResendEmailConfig, "from" | "apiKey">,
  fetchImpl: typeof fetch = fetch,
): EmailTransport {
  const secrets = [config.apiKey];
  return {
    provider: "resend",
    async send(rawMessage: EmailMessage): Promise<EmailSendResult> {
      const message = validateEmailMessage(rawMessage);
      let response: Response;
      try {
        response = await fetchImpl(RESEND_API_URL, {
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
      } catch (error) {
        throw new EmailTransportError("provider-error", sanitizeProviderError(error, secrets));
      }

      const body = (await response.json().catch(() => null)) as {
        id?: unknown;
        message?: unknown;
        error?: { message?: unknown };
      } | null;

      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          throw new EmailTransportError(
            "provider-error",
            "Email provider rejected the server credentials or sender address. Check the server email configuration.",
          );
        }
        const providerDetail =
          typeof body?.message === "string"
            ? body.message
            : typeof body?.error?.message === "string"
              ? body.error.message
              : `HTTP ${response.status}`;
        throw new EmailTransportError(
          "provider-error",
          sanitizeProviderError(
            new Error(`Resend rejected the message: ${providerDetail}`),
            secrets,
          ),
        );
      }

      return {
        provider: "resend",
        messageId: typeof body?.id === "string" && body.id.trim() ? body.id.trim() : null,
      };
    },
  };
}

export type SmtpTransporterLike = {
  sendMail(mailOptions: Record<string, unknown>): Promise<{ messageId?: unknown }>;
  close(): void;
};

export function createSmtpTransport(
  config: Pick<SmtpEmailConfig, "from" | "host" | "port" | "secure" | "user" | "pass">,
  createTransporter: (options: Record<string, unknown>) => SmtpTransporterLike = (options) =>
    nodemailer.createTransport(options),
): EmailTransport {
  const combinedAuth =
    config.user && config.pass
      ? [`${config.user}:${config.pass}`, `\u0000${config.user}\u0000${config.pass}`]
      : [];
  const secrets = [config.host, config.user, config.pass, ...combinedAuth];

  return {
    provider: "smtp",
    async send(rawMessage: EmailMessage): Promise<EmailSendResult> {
      const message = validateEmailMessage(rawMessage);
      const transporter = createTransporter({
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
        throw new EmailTransportError("provider-error", sanitizeProviderError(error, secrets));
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
