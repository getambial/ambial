import { expect, it } from "vitest";
import { MoneyInputError, parseMoney } from "../money/index.ts";
import { InvoiceValidationError } from "./index.ts";
import { validateInvoiceParties } from "./billing.ts";

it("exposes a stable billing validation code while preserving the original Error message", () => {
  expect(() => validateInvoiceParties({})).toThrow(
    "Add the customer billing details before issuing the invoice.",
  );
  try {
    validateInvoiceParties({});
  } catch (error) {
    expect(error).toBeInstanceOf(InvoiceValidationError);
    expect(error).toMatchObject({ code: "billing-party-required", values: { party: "customer" } });
  }
});

it("keeps decimal input failures compatible with TypeError and exposes their reason", () => {
  expect(() => parseMoney("1.234", "GBP")).toThrow(TypeError);
  try {
    parseMoney("1.234", "GBP");
  } catch (error) {
    expect(error).toBeInstanceOf(MoneyInputError);
    expect(error).toMatchObject({
      code: "decimal-format",
      message: "Amount must be a decimal string with at most two fractional digits",
    });
  }
});
