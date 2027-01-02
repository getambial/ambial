import "server-only";

import { type RenderedEmailContent, renderEmail, singleLine } from "./base-template";

function greeting(name?: string | null): string {
  const clean = name ? singleLine(name) : "";
  return clean ? `Hello ${clean},` : "Hello,";
}

function formatExpiryHours(hours: number): string {
  return hours === 1 ? "1 hour" : `${hours} hours`;
}

export function renderPasswordResetEmail({
  name,
  url,
  expiresInHours = 1,
}: {
  name?: string | null;
  url: string;
  expiresInHours?: number;
}): RenderedEmailContent {
  const expiry = formatExpiryHours(expiresInHours);
  return renderEmail({
    subject: "Reset your Ambial password",
    preheader: `Use this link to set a new password. It expires in ${expiry}.`,
    brandName: "Ambial",
    eyebrow: "Account security",
    heading: "Reset your password",
    intro: `${greeting(name)} we received a request to reset the password for your Ambial account.`,
    blocks: [
      {
        type: "button",
        label: "Reset password",
        href: url,
        showFallbackUrl: true,
      },
      {
        type: "paragraph",
        muted: true,
        text: `This link expires in ${expiry} and can only be used once. Setting a new password signs out any other active sessions.`,
      },
    ],
    footer: "Sent by Ambial",
    footerNote:
      "If you did not request a password reset, you can safely ignore this email. Your password will remain unchanged.",
  });
}

export function renderEmailVerificationEmail({
  name,
  url,
  expiresInHours = 24,
}: {
  name?: string | null;
  url: string;
  expiresInHours?: number;
}): RenderedEmailContent {
  const expiry = formatExpiryHours(expiresInHours);
  return renderEmail({
    subject: "Verify your Ambial email address",
    preheader: "Confirm your email address for your Ambial account.",
    brandName: "Ambial",
    eyebrow: "Email verification",
    heading: "Verify your email address",
    intro: `${greeting(name)} please confirm this email address for your Ambial account.`,
    blocks: [
      {
        type: "button",
        label: "Verify email address",
        href: url,
        showFallbackUrl: true,
      },
      {
        type: "paragraph",
        muted: true,
        text: `This verification link expires in ${expiry}.`,
      },
    ],
    footer: "Sent by Ambial",
    footerNote:
      "If you did not create an Ambial account or request this email, you can safely ignore it.",
  });
}

export function renderChangeEmailConfirmationEmail({
  name,
  currentEmail,
  newEmail,
  url,
  expiresInHours = 24,
}: {
  name?: string | null;
  currentEmail: string;
  newEmail: string;
  url: string;
  expiresInHours?: number;
}): RenderedEmailContent {
  const expiry = formatExpiryHours(expiresInHours);
  const cleanCurrent = singleLine(currentEmail);
  const cleanNew = singleLine(newEmail);
  return renderEmail({
    subject: "Confirm your Ambial email change",
    preheader: `Confirm changing your Ambial email address to ${cleanNew}.`,
    brandName: "Ambial",
    eyebrow: "Account security",
    heading: "Confirm your email change",
    intro: `${greeting(name)} we received a request to change the email address on your Ambial account.`,
    blocks: [
      {
        type: "details",
        rows: [
          { label: "Current email", value: cleanCurrent },
          { label: "New email", value: cleanNew },
        ],
      },
      {
        type: "button",
        label: "Confirm email change",
        href: url,
        showFallbackUrl: true,
      },
      {
        type: "paragraph",
        muted: true,
        text: `After confirming, we will send a final verification link to ${cleanNew}. This link expires in ${expiry}.`,
      },
    ],
    footer: "Sent by Ambial",
    footerNote:
      "If you did not request this change, ignore this email and consider updating your password.",
  });
}
