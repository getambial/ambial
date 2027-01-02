import "server-only";

export type EmailProviderKind = "smtp" | "resend";

export type EmailAvailability = {
  configured: boolean;
  provider: EmailProviderKind | null;
};

export type ResendEmailConfig = {
  configured: true;
  provider: "resend";
  from: string;
  apiKey: string;
};

export type SmtpEmailConfig = {
  configured: true;
  provider: "smtp";
  from: string;
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
};

export type UnconfiguredEmailConfig = {
  configured: false;
  reason:
    | "missing-from"
    | "invalid-from"
    | "missing-provider"
    | "invalid-provider"
    | "invalid-smtp-port";
};

export type ResolvedEmailConfig = ResendEmailConfig | SmtpEmailConfig | UnconfiguredEmailConfig;

const SIMPLE_EMAIL_PATTERN = /^[^\s@<>",;\\]+@[^\s@<>",;\\]+\.[^\s@<>",;\\]{2,}$/;

// Rejects C0/DEL/C1 controls and Unicode line/paragraph separators to prevent header injection.
function isControlCharCode(code: number): boolean {
  return (
    code <= 0x1f ||
    code === 0x7f ||
    (code >= 0x80 && code <= 0x9f) ||
    code === 0x2028 ||
    code === 0x2029
  );
}

export function hasHeaderControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (isControlCharCode(value.charCodeAt(i))) return true;
  }
  return false;
}

export function stripControlChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    out += isControlCharCode(value.charCodeAt(i)) ? " " : value[i];
  }
  return out;
}

export function normalizeEmailAddress(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 320 || hasHeaderControlChars(trimmed)) return null;
  if (!SIMPLE_EMAIL_PATTERN.test(trimmed)) return null;
  return trimmed;
}

export function parseFromHeader(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 380 || hasHeaderControlChars(trimmed)) return null;
  const plain = normalizeEmailAddress(trimmed);
  if (plain) return plain;

  const angleMatch = /^([^<>]+)<([^<>]+)>$/.exec(trimmed);
  if (!angleMatch?.[1] || !angleMatch[2]) return null;
  const displayName = angleMatch[1]
    .trim()
    .replace(/^"(.*)"$/, "$1")
    .trim();
  const address = normalizeEmailAddress(angleMatch[2]);
  if (!displayName || !address || displayName.length > 120) return null;
  if (/["\\]/.test(displayName)) return null;
  const safeName = /[()<>@,;:.[\]]/.test(displayName) ? `"${displayName}"` : displayName;
  return `${safeName} <${address}>`;
}

export function resolveEmailConfig(
  env: Record<string, string | undefined> = process.env,
): ResolvedEmailConfig {
  const rawFrom = env.AMBIAL_EMAIL_FROM?.trim();
  if (!rawFrom) return { configured: false, reason: "missing-from" };
  const from = parseFromHeader(rawFrom);
  if (!from) return { configured: false, reason: "invalid-from" };

  const explicitProvider = env.AMBIAL_EMAIL_PROVIDER?.trim().toLowerCase();
  if (explicitProvider && explicitProvider !== "resend" && explicitProvider !== "smtp") {
    return { configured: false, reason: "invalid-provider" };
  }

  const resendApiKey = env.AMBIAL_RESEND_API_KEY?.trim();
  const smtpHost = env.AMBIAL_SMTP_HOST?.trim();

  const chosenProvider: EmailProviderKind | null =
    explicitProvider === "resend"
      ? resendApiKey
        ? "resend"
        : null
      : explicitProvider === "smtp"
        ? smtpHost
          ? "smtp"
          : null
        : resendApiKey
          ? "resend"
          : smtpHost
            ? "smtp"
            : null;

  if (!chosenProvider) return { configured: false, reason: "missing-provider" };

  if (chosenProvider === "resend") {
    return {
      configured: true,
      provider: "resend",
      from,
      apiKey: resendApiKey as string,
    };
  }

  if (!smtpHost || hasHeaderControlChars(smtpHost)) {
    return { configured: false, reason: "missing-provider" };
  }
  const rawPort = env.AMBIAL_SMTP_PORT?.trim();
  let port = 587;
  if (rawPort) {
    if (!/^\d+$/.test(rawPort)) return { configured: false, reason: "invalid-smtp-port" };
    const parsed = Number(rawPort);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      return { configured: false, reason: "invalid-smtp-port" };
    }
    port = parsed;
  }
  const rawSecure = env.AMBIAL_SMTP_SECURE?.trim().toLowerCase();
  const secure = rawSecure === "true" ? true : rawSecure === "false" ? false : port === 465;

  const user = env.AMBIAL_SMTP_USER?.trim() || undefined;
  const pass = env.AMBIAL_SMTP_PASS || undefined;
  return {
    configured: true,
    provider: "smtp",
    from,
    host: smtpHost,
    port,
    secure,
    ...(user ? { user, pass: pass ?? "" } : {}),
  };
}

export function getEmailAvailability(
  env: Record<string, string | undefined> = process.env,
): EmailAvailability {
  const resolved = resolveEmailConfig(env);
  return resolved.configured
    ? { configured: true, provider: resolved.provider }
    : { configured: false, provider: null };
}
