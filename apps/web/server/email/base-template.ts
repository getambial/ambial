import "server-only";

import { normalizeEmailAddress, stripControlChars } from "./config";

export const EMAIL_THEME = {
  canvas: "#f4f7f9",
  surface: "#ffffff",
  surfaceSubtle: "#f4f7f9",
  border: "#e3e8eb",
  ink: "#172128",
  inkSecondary: "#5b6770",
  inkMuted: "#6b7780",
  accent: "#384ee8",
  buttonBg: "#172128",
  buttonText: "#ffffff",
  fontStack: "-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif",
} as const;

export type RenderedEmailContent = {
  subject: string;
  html: string;
  text: string;
  replyTo?: string;
};

export type EmailDetailRow = {
  label: string;
  value: string;
  emphasize?: boolean;
};

export type EmailBlock =
  | { type: "paragraph"; text: string; muted?: boolean }
  | { type: "callout"; text: string }
  | { type: "details"; rows: readonly EmailDetailRow[] }
  | { type: "button"; label: string; href: string; showFallbackUrl?: boolean }
  | { type: "divider" };

export type EmailTemplateSpec = {
  subject: string;
  preheader?: string;
  /** Displayed above the card for system emails (e.g. "Ambial"). */
  brandName?: string;
  eyebrow?: string;
  heading: string;
  intro?: string;
  blocks?: readonly EmailBlock[];
  footer: string;
  footerNote?: string;
  replyTo?: string;
};

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function singleLine(value: string): string {
  return stripControlChars(value).replace(/\s+/g, " ").trim();
}

export function assertSafeEmailUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Email link URL must be a valid http or https URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Email link URL must use http or https.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Email link URL must not contain credentials.");
  }
  return parsed.href;
}

function renderHtmlBlock(block: EmailBlock): string {
  switch (block.type) {
    case "paragraph": {
      const color = block.muted ? EMAIL_THEME.inkMuted : EMAIL_THEME.inkSecondary;
      const fontSize = block.muted ? "13px" : "14px";
      return `<p style="margin:16px 0 0;font-size:${fontSize};line-height:1.55;color:${color};">${escapeHtml(block.text)}</p>`;
    }
    case "callout":
      return `<div style="margin:20px 0 0;padding:14px 16px;background:${EMAIL_THEME.surfaceSubtle};border-radius:8px;font-size:14px;line-height:1.55;color:${EMAIL_THEME.ink};white-space:pre-wrap;">${escapeHtml(block.text)}</div>`;
    case "details": {
      const rows = block.rows
        .map((row) => {
          const valueStyle = row.emphasize
            ? `font-size:20px;font-weight:700;color:${EMAIL_THEME.ink};font-variant-numeric:tabular-nums;`
            : `font-size:14px;font-weight:500;color:${EMAIL_THEME.ink};font-variant-numeric:tabular-nums;`;
          return `<tr>
            <td style="padding:6px 12px 6px 0;font-size:13px;color:${EMAIL_THEME.inkSecondary};vertical-align:top;">${escapeHtml(row.label)}</td>
            <td align="right" style="padding:6px 0;${valueStyle}vertical-align:top;word-break:break-word;">${escapeHtml(row.value)}</td>
          </tr>`;
        })
        .join("\n");
      return `<table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="margin:22px 0 0;border-top:1px solid ${EMAIL_THEME.border};border-bottom:1px solid ${EMAIL_THEME.border};padding:12px 0;">
        ${rows}
      </table>`;
    }
    case "button": {
      const safeHref = assertSafeEmailUrl(block.href);
      const fallback = block.showFallbackUrl
        ? `<p style="margin:14px 0 0;font-size:12px;line-height:1.5;color:${EMAIL_THEME.inkMuted};word-break:break-all;">Or copy and paste this link into your browser:<br /><a href="${escapeHtml(safeHref)}" style="color:${EMAIL_THEME.inkSecondary};text-decoration:underline;">${escapeHtml(safeHref)}</a></p>`
        : "";
      return `<p style="margin:24px 0 0;">
        <a href="${escapeHtml(safeHref)}" style="display:inline-block;background:${EMAIL_THEME.buttonBg};color:${EMAIL_THEME.buttonText};font-size:14px;font-weight:600;padding:12px 24px;border-radius:999px;text-decoration:none;">${escapeHtml(block.label)}</a>
      </p>${fallback}`;
    }
    case "divider":
      return `<hr style="margin:22px 0 0;border:0;border-top:1px solid ${EMAIL_THEME.border};" />`;
  }
}

function renderTextBlock(block: EmailBlock): string[] {
  switch (block.type) {
    case "paragraph":
    case "callout":
      return ["", block.text];
    case "details":
      return ["", ...block.rows.map((row) => `${row.label}: ${row.value}`)];
    case "button": {
      const safeHref = assertSafeEmailUrl(block.href);
      return ["", `${block.label}: ${safeHref}`];
    }
    case "divider":
      return ["", "---"];
  }
}

/**
 * Shared base layout for all Ambial emails (auth, invoicing, and future notifications).
 * Produces matching, HTML-escaped markup and plain-text output from one declarative spec.
 */
export function renderEmail(spec: EmailTemplateSpec): RenderedEmailContent {
  const subject = singleLine(spec.subject).slice(0, 300);
  if (!subject) {
    throw new Error("Email subject must not be empty.");
  }

  let replyTo: string | undefined;
  if (spec.replyTo?.trim()) {
    const normalized = normalizeEmailAddress(spec.replyTo);
    if (!normalized) {
      throw new Error("Email reply-to address is invalid.");
    }
    replyTo = normalized;
  }

  const brandName = spec.brandName ? singleLine(spec.brandName) : "";
  const preheader = spec.preheader ? singleLine(spec.preheader) : "";
  const eyebrow = spec.eyebrow ? singleLine(spec.eyebrow) : "";
  const heading = singleLine(spec.heading);
  const footer = singleLine(spec.footer);
  const footerNote = spec.footerNote ? spec.footerNote.trim() : "";

  const preheaderHtml = preheader
    ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${escapeHtml(preheader)}${"&nbsp;&zwnj;".repeat(24)}</div>`
    : "";

  const brandHeaderHtml = brandName
    ? `<tr><td style="padding:0 0 18px 4px;">
        <span style="font-size:17px;font-weight:700;letter-spacing:-0.02em;color:${EMAIL_THEME.ink};">${escapeHtml(brandName)}</span>
      </td></tr>`
    : "";

  const eyebrowHtml = eyebrow
    ? `<p style="margin:0 0 6px;font-size:12px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:${EMAIL_THEME.inkMuted};">${escapeHtml(eyebrow)}</p>`
    : "";

  const introHtml = spec.intro
    ? `<p style="margin:0;font-size:14px;line-height:1.55;color:${EMAIL_THEME.inkSecondary};">${escapeHtml(spec.intro)}</p>`
    : "";

  const blocksHtml = (spec.blocks ?? []).map(renderHtmlBlock).join("\n");

  const footerNoteHtml = footerNote
    ? `<p style="margin:8px 0 0;font-size:12px;line-height:1.5;color:${EMAIL_THEME.inkMuted};">${escapeHtml(footerNote)}</p>`
    : "";

  const html = `<!DOCTYPE html>
<html lang="en-GB">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background:${EMAIL_THEME.canvas};font-family:${EMAIL_THEME.fontStack};color:${EMAIL_THEME.ink};">
${preheaderHtml}
<table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="background:${EMAIL_THEME.canvas};padding:32px 16px;">
  <tr><td align="center">
    <table width="600" cellpadding="0" cellspacing="0" role="presentation" style="max-width:600px;width:100%;">
      ${brandHeaderHtml}
      <tr><td style="background:${EMAIL_THEME.surface};border-radius:12px;border:1px solid ${EMAIL_THEME.border};padding:32px;">
        ${eyebrowHtml}
        <h1 style="margin:0 0 10px;font-size:22px;font-weight:600;letter-spacing:-0.02em;line-height:1.3;color:${EMAIL_THEME.ink};">${escapeHtml(heading)}</h1>
        ${introHtml}
        ${blocksHtml}
      </td></tr>
      <tr><td style="padding:20px 8px 0;text-align:center;">
        <p style="margin:0;font-size:12px;color:${EMAIL_THEME.inkMuted};">${escapeHtml(footer)}</p>
        ${footerNoteHtml}
      </td></tr>
    </table>
  </td></tr>
</table>
</body>
</html>`;

  const textLines: string[] = [
    eyebrow ? `${heading} (${eyebrow})` : heading,
    ...(spec.intro ? ["", spec.intro] : []),
    ...(spec.blocks ?? []).flatMap(renderTextBlock),
    ...(footerNote ? ["", footerNote] : []),
    "",
    footer,
  ];

  return {
    subject,
    html,
    text: textLines.join("\n"),
    ...(replyTo ? { replyTo } : {}),
  };
}
