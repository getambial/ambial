import { InvoiceValidationError, type InvoiceValidationCode } from "@ambial/core/invoices";
import { createMoney, isCurrency, MoneyInputError } from "@ambial/core/money";
import { formatMoney } from "@/components/money/format-money";
import { t, type MessageKey } from "@/i18n";
import { CompanyLogoError } from "@/lib/company-logo";
import { CountryFieldValidationError } from "@/lib/country-packs";

const validationMessages = {
  "quantity-decimal": "invoices.validationQuantityDecimal",
  "quantity-positive": "invoices.validationQuantityPositive",
  "sections-required": "invoices.validationSectionsRequired",
  "section-title-required": "invoices.validationSectionTitleRequired",
  "lines-required": "invoices.validationLinesRequired",
  "line-description-required": "invoices.validationLineDescriptionRequired",
  "line-unit-text": "invoices.validationLineUnitText",
  "line-tax-invalid": "invoices.validationLineTaxInvalid",
  "customer-name-required": "invoices.validationCustomerNameRequired",
  "description-required": "invoices.validationDescriptionRequired",
  "currency-unsupported": "invoices.validationCurrencyUnsupported",
  "customer-name-mismatch": "invoices.validationCustomerNameMismatch",
  "issue-date-invalid": "invoices.validationIssueDateInvalid",
  "due-date-invalid": "invoices.validationDueDateInvalid",
  "due-date-before-issue": "invoices.validationDueDateBeforeIssue",
  "invoice-changed": "invoices.validationInvoiceChanged",
  "billing-details-text": "invoices.validationBillingDetailsText",
  "company-name-required": "invoices.validationCompanyNameRequired",
  "company-details-text": "invoices.validationCompanyDetailsText",
  "payment-terms-invalid": "invoices.validationPaymentTermsInvalid",
  "customer-required": "invoices.validationCustomerRequired",
  "rate-negative": "invoices.validationRateNegative",
  "amount-nonpositive": "invoices.validationAmountNonpositive",
  "billing-party-required": "invoices.validationBillingPartyRequired",
  "billing-address-required": "invoices.validationBillingAddressRequired",
  "billing-email-invalid": "invoices.validationBillingEmailInvalid",
} satisfies Record<InvoiceValidationCode, MessageKey>;

export function invoiceValidationMessage(error: unknown, fallback: string): string {
  if (error instanceof CountryFieldValidationError) return error.message;
  if (error instanceof CompanyLogoError)
    return t(
      error.code === "logo-size" ? "invoices.validationLogoSize" : "invoices.validationLogoFormat",
    );
  if (error instanceof MoneyInputError)
    return t(
      error.code === "decimal-type"
        ? "invoices.validationDecimalType"
        : "invoices.validationDecimalFormat",
    );
  if (error instanceof InvoiceValidationError) {
    const currency = error.values.currency;
    const values = isCurrency(currency)
      ? { ...error.values, zero: formatMoney(createMoney(0n, currency)) }
      : error.values;
    return t(validationMessages[error.code], values);
  }
  return error instanceof Error ? error.message : fallback;
}
