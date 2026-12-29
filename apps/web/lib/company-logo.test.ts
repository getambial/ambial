import { describe, expect, it } from "vitest";
import { MAX_COMPANY_LOGO_BYTES, validateCompanyLogo } from "./company-logo";

const logo = "data:image/png;base64,iVBORw0KGgo=";

describe("company logos", () => {
  it("accepts PNG and JPEG data with matching signatures", () => {
    expect(validateCompanyLogo(logo)).toBe(logo);
    const jpeg = "data:image/jpeg;base64,/9j//9k=";
    expect(validateCompanyLogo(jpeg)).toBe(jpeg);
    expect(validateCompanyLogo("")).toBe("");
  });

  it.each([
    "https://example.test/logo.png",
    "data:image/svg+xml;base64,PHN2Zz4=",
    "data:image/jpeg;base64,iVBORw0KGgo=",
    "data:image/png;base64,invalid",
    "data:image/png;base64,SGVsbG8=",
  ])("rejects unsupported or mismatched logo data %s", (value) => {
    expect(() => validateCompanyLogo(value)).toThrow("PNG or JPEG");
  });

  it("rejects oversized logos", () => {
    const oversized = `data:image/png;base64,${btoa(`\x89PNG\r\n\x1a\n${"a".repeat(MAX_COMPANY_LOGO_BYTES)}`)}`;
    expect(() => validateCompanyLogo(oversized)).toThrow("96 KB");
  });
});
