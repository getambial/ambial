import type { BillingParty } from "@ambial/core/invoices";

export const MAX_COMPANY_LOGO_BYTES = 96 * 1024;

export type CompanyLogoErrorCode = "logo-format" | "logo-size";

export class CompanyLogoError extends Error {
  constructor(
    public readonly code: CompanyLogoErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CompanyLogoError";
  }
}

export function validateCompanyLogo(value: string): string {
  if (typeof value !== "string") {
    throw new CompanyLogoError("logo-format", "Choose a PNG or JPEG logo.");
  }
  if (!value) return "";
  const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]*={0,2})$/.exec(value);
  const mime = match?.[1];
  const encoded = match?.[2];
  if (!encoded || encoded.length % 4 !== 0) {
    throw new CompanyLogoError("logo-format", "Choose a PNG or JPEG logo.");
  }
  if (encoded.length > Math.ceil(MAX_COMPANY_LOGO_BYTES / 3) * 4) {
    throw new CompanyLogoError("logo-size", "Choose a logo smaller than 96 KB.");
  }
  let decoded: string;
  try {
    decoded = atob(encoded);
  } catch {
    throw new CompanyLogoError("logo-format", "Choose a PNG or JPEG logo.");
  }
  if (decoded.length > MAX_COMPANY_LOGO_BYTES) {
    throw new CompanyLogoError("logo-size", "Choose a logo smaller than 96 KB.");
  }
  const png = "\x89PNG\r\n\x1a\n";
  const valid =
    mime === "png"
      ? decoded.startsWith(png)
      : decoded.startsWith("\xff\xd8\xff") && decoded.endsWith("\xff\xd9");
  if (!valid) {
    throw new CompanyLogoError("logo-format", "Choose a PNG or JPEG logo.");
  }
  return value;
}

export function validateSellerLogo(party: BillingParty | undefined): void {
  if (party?.logoDataUrl !== undefined) {
    validateCompanyLogo(party.logoDataUrl);
  }
}
