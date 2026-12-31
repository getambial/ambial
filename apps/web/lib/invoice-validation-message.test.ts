import { InvoiceValidationError, lineAmount } from "@ambial/core/invoices";
import { MoneyInputError, parseMoney } from "@ambial/core/money";
import { expect, it } from "vitest";
import { invoiceValidationMessage } from "./invoice-validation-message";

it("uses stable validation data to display party fields independently of the diagnostic language", () => {
  const error = new InvoiceValidationError("billing-address-required", "Diagnostic text", {
    party: "customer",
    field: "postalCode",
  });
  expect(invoiceValidationMessage(error, "Fallback")).toBe("Enter the customer postal code.");
  expect(
    invoiceValidationMessage(
      new InvoiceValidationError("billing-party-required", "Diagnostic", { party: "company" }),
      "Fallback",
    ),
  ).toBe("Add the company billing details before issuing the invoice.");
});

it("preserves invoice currency in a translated negative rate error", () => {
  try {
    lineAmount({ id: "one", description: "Work", quantity: "1", rate: "-0.01", unit: "" }, "EUR");
    throw new Error("Expected invalid rate");
  } catch (error) {
    expect(error).toBeInstanceOf(InvoiceValidationError);
    expect(invoiceValidationMessage(error, "Fallback")).toBe("Enter a rate of €0.00 EUR or more.");
  }
});

it("translates invalid numeric input while keeping the core TypeError contract", () => {
  try {
    parseMoney("1.234", "GBP");
    throw new Error("Expected invalid decimal");
  } catch (error) {
    expect(error).toBeInstanceOf(TypeError);
    expect(error).toBeInstanceOf(MoneyInputError);
    expect(invoiceValidationMessage(error, "Fallback")).toBe(
      "Amount must be an exact decimal matching the selected currency’s decimal places",
    );
  }
});

it("retains already translated service errors and uses the caller fallback for unknown failures", () => {
  expect(invoiceValidationMessage(new Error("Recorded invoice changed."), "Fallback")).toBe(
    "Recorded invoice changed.",
  );
  expect(invoiceValidationMessage(null, "Fallback")).toBe("Fallback");
});
