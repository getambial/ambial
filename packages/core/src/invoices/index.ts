export { InvoiceValidationError, type InvoiceValidationCode } from "./validation-error.ts";
import { InvoiceValidationError } from "./validation-error.ts";
export { invoiceDueDate } from "./due-date.ts";

import {
  sameBillingParty,
  validateBillingCustomer,
  validateBillingParty,
  validateInvoiceParties,
  type BillingCustomer,
  type BillingParty,
} from "./billing.ts";
export {
  type BillingCustomer,
  type BillingParty,
  isBillingCustomer,
  isBillingParty,
  sameBillingParty,
  validateBillingCustomer,
  validateBillingParty,
} from "./billing.ts";

import {
  createMoney,
  currencySymbols,
  isCurrency,
  moneyDecimal,
  type Currency,
  type Money,
  parseMoney,
} from "../money/index.ts";
import {
  type DocumentTaxResult,
  type TaxRate,
  type TaxTreatment,
  TaxValidationError,
  calculateDocumentTax,
  createTaxRate,
} from "../tax/index.ts";

export type InvoiceLineTax = Readonly<{
  rateId: string;
  code: string;
  name: string;
  percentage: string;
  treatment: TaxTreatment;
}>;

export type InvoiceLine = {
  id: string;
  description: string;
  quantity: string;
  unit: string;
  rate: string;
  tax?: InvoiceLineTax;
};

export type InvoiceSection = {
  id: string;
  title: string;
  lines: InvoiceLine[];
};

export type InvoiceTerms = {
  customer: string;
  buyer?: BillingCustomer;
  seller?: BillingParty;
  description: string;
  amount: string;
  netAmount?: string;
  taxAmount?: string;
  currency: Currency;
  issueDate: string;
  dueDate: string;
  sections?: InvoiceSection[];
};

export function invoiceCurrency(terms: Pick<InvoiceTerms, "currency">): Currency {
  if (!isCurrency(terms.currency)) {
    throw new InvoiceValidationError(
      "currency-unsupported",
      "Choose a supported ISO 4217 currency.",
    );
  }
  return terms.currency;
}

function zeroAmountLabel(currency: Currency): string {
  return `${currencySymbols[currency]}${moneyDecimal(createMoney(0n, currency))} ${currency}`;
}

export type Invoice = InvoiceTerms & {
  issuedAt?: string;
  payment?: { lineId: string; approvedAt: string };
};

export function invoiceSections(terms: InvoiceTerms): InvoiceSection[] {
  return (
    terms.sections ?? [
      {
        id: "legacy-section",
        title: "Services",
        lines: [
          {
            id: "legacy-line",
            description: terms.description,
            quantity: "1",
            unit: "item",
            rate: terms.amount,
          },
        ],
      },
    ]
  );
}

export function lineAmount(line: InvoiceLine, currency: Currency): Money {
  if (!isCurrency(currency)) {
    throw new InvoiceValidationError(
      "currency-unsupported",
      "Choose a supported ISO 4217 currency.",
    );
  }
  const quantity =
    typeof line.quantity === "string" ? /^(0|[1-9]\d*)(?:\.(\d+))?$/.exec(line.quantity) : null;
  if (!quantity || quantity[0] !== line.quantity) {
    throw new InvoiceValidationError(
      "quantity-decimal",
      "Enter a quantity greater than zero as a decimal number.",
    );
  }
  const numerator = BigInt(`${quantity[1]}${quantity[2] ?? ""}`);
  if (numerator <= 0n)
    throw new InvoiceValidationError("quantity-positive", "Enter a quantity greater than zero.");
  const denominator = 10n ** BigInt(quantity[2]?.length ?? 0);
  const rate = parseMoney(line.rate, currency);
  if (rate.minorUnits < 0n) {
    throw new InvoiceValidationError(
      "rate-negative",
      `Enter a rate of ${zeroAmountLabel(currency)} or more.`,
      { currency },
    );
  }
  const product = numerator * rate.minorUnits;
  return createMoney((2n * product + denominator) / (2n * denominator), currency);
}

export function sectionAmount(section: InvoiceSection, currency: Currency): Money {
  if (!isCurrency(currency)) {
    throw new InvoiceValidationError(
      "currency-unsupported",
      "Choose a supported ISO 4217 currency.",
    );
  }
  return createMoney(
    section.lines.reduce((total, line) => total + lineAmount(line, currency).minorUnits, 0n),
    currency,
  );
}

function validateLineTax(tax: unknown): { normalized: InvoiceLineTax; rate: TaxRate } {
  if (typeof tax !== "object" || tax === null) {
    throw new InvoiceValidationError("line-tax-invalid", "Choose a valid tax rate.");
  }
  const candidate = tax as Record<string, unknown>;
  try {
    const rate = createTaxRate({
      id: candidate.rateId as string,
      code: candidate.code as string,
      name: candidate.name as string,
      percentage: candidate.percentage as string,
      treatment: candidate.treatment as TaxTreatment,
    });
    return {
      rate,
      normalized: Object.freeze({
        rateId: rate.id,
        code: rate.code,
        name: rate.name,
        percentage: rate.percentage,
        treatment: rate.treatment,
      }),
    };
  } catch (error) {
    if (error instanceof TaxValidationError) {
      throw new InvoiceValidationError("line-tax-invalid", error.message);
    }
    throw error;
  }
}

export function invoiceTaxSummary(terms: InvoiceTerms): DocumentTaxResult | null {
  const currency = invoiceCurrency(terms);
  if (terms.sections === undefined) return null;
  if (!Array.isArray(terms.sections)) {
    throw new InvoiceValidationError("sections-required", "Add at least one invoice section.");
  }
  const allLines: InvoiceLine[] = [];
  for (const section of terms.sections) {
    if (typeof section !== "object" || section === null || !Array.isArray(section.lines)) {
      throw new InvoiceValidationError("lines-required", "Add at least one line to each section.");
    }
    for (const line of section.lines) {
      if (typeof line !== "object" || line === null) {
        throw new Error("Each invoice line must have a unique ID.");
      }
      allLines.push(line);
    }
  }
  const taxedCount = allLines.filter((line) => line.tax !== undefined).length;
  if (taxedCount === 0) return null;
  if (taxedCount !== allLines.length) {
    throw new InvoiceValidationError(
      "line-tax-invalid",
      "Choose a tax rate for every invoice line.",
    );
  }
  try {
    return calculateDocumentTax({
      currency,
      mode: "exclusive",
      roundingStrategy: "per-rate",
      rounding: "half-away-from-zero",
      lines: allLines.map((line) => ({
        id: line.id,
        amount: lineAmount(line, currency),
        rate: validateLineTax(line.tax).rate,
      })),
    });
  } catch (error) {
    if (error instanceof TaxValidationError) {
      if (error.code === "empty-entry-id" || error.code === "duplicate-entry-id") {
        throw new Error("Each invoice line must have a unique ID.");
      }
      throw new InvoiceValidationError("line-tax-invalid", error.message);
    }
    throw error;
  }
}

/** Parses the stored net amount (derived by `validateInvoiceTerms`), falling back to `amount` on untaxed invoices. */
export function invoiceNetAmount(
  terms: Pick<InvoiceTerms, "amount" | "netAmount" | "currency">,
): Money {
  return parseMoney(terms.netAmount ?? terms.amount, invoiceCurrency(terms));
}

/** Parses the stored tax amount (derived by `validateInvoiceTerms`), returning zero on untaxed invoices. */
export function invoiceTaxAmount(terms: Pick<InvoiceTerms, "taxAmount" | "currency">): Money {
  const currency = invoiceCurrency(terms);
  return terms.taxAmount !== undefined
    ? parseMoney(terms.taxAmount, currency)
    : createMoney(0n, currency);
}

function validatedSections(sections: InvoiceSection[], currency: Currency): InvoiceSection[] {
  if (!Array.isArray(sections) || sections.length === 0) {
    throw new InvoiceValidationError("sections-required", "Add at least one invoice section.");
  }
  const sectionIds = new Set<string>();
  const lineIds = new Set<string>();
  let taxedLines = 0;
  let totalLines = 0;
  const result = sections.map((section) => {
    const sectionId =
      typeof section === "object" && section !== null && typeof section.id === "string"
        ? section.id.trim()
        : "";
    if (!sectionId || sectionIds.has(sectionId)) {
      throw new Error("Each section must have a unique ID.");
    }
    sectionIds.add(sectionId);
    if (typeof section.title !== "string" || !section.title.trim()) {
      throw new InvoiceValidationError("section-title-required", "Enter a section title.");
    }
    if (!Array.isArray(section.lines) || section.lines.length === 0) {
      throw new InvoiceValidationError("lines-required", "Add at least one line to each section.");
    }
    const lines = section.lines.map((line: InvoiceLine) => {
      const lineId =
        typeof line === "object" && line !== null && typeof line.id === "string"
          ? line.id.trim()
          : "";
      if (!lineId || lineIds.has(lineId)) {
        throw new Error("Each invoice line must have a unique ID.");
      }
      lineIds.add(lineId);
      if (typeof line.description !== "string" || !line.description.trim()) {
        throw new InvoiceValidationError("line-description-required", "Enter a line description.");
      }
      if (typeof line.unit !== "string") {
        throw new InvoiceValidationError("line-unit-text", "Enter the unit as text.");
      }
      lineAmount(line, currency);
      totalLines += 1;
      const tax = line.tax === undefined ? undefined : validateLineTax(line.tax).normalized;
      if (tax !== undefined) taxedLines += 1;
      return Object.freeze({
        id: lineId,
        description: line.description.trim(),
        quantity: line.quantity,
        unit: line.unit.trim(),
        rate: line.rate,
        ...(tax ? { tax } : {}),
      });
    });
    Object.freeze(lines);
    return Object.freeze({ id: sectionId, title: section.title.trim(), lines });
  });
  if (taxedLines > 0 && taxedLines !== totalLines) {
    throw new InvoiceValidationError(
      "line-tax-invalid",
      "Choose a tax rate for every invoice line.",
    );
  }
  Object.freeze(result);
  return result;
}

function calendarDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function validateInvoiceTerms(terms: InvoiceTerms): InvoiceTerms {
  if (typeof terms.customer !== "string" || !terms.customer.trim()) {
    throw new InvoiceValidationError("customer-name-required", "Enter a customer name.");
  }
  if (typeof terms.description !== "string" || !terms.description.trim()) {
    throw new InvoiceValidationError("description-required", "Enter a description.");
  }
  const currency = invoiceCurrency(terms);
  const buyer = terms.buyer === undefined ? undefined : validateBillingCustomer(terms.buyer);
  const seller = terms.seller === undefined ? undefined : validateBillingParty(terms.seller);
  if (buyer && buyer.name !== terms.customer.trim()) {
    throw new InvoiceValidationError(
      "customer-name-mismatch",
      "The customer name must match the selected customer.",
    );
  }
  const sections =
    terms.sections === undefined ? undefined : validatedSections(terms.sections, currency);
  if (sections === undefined && (terms.netAmount !== undefined || terms.taxAmount !== undefined)) {
    throw new InvoiceValidationError(
      "line-tax-invalid",
      "Invoice tax totals require invoice lines.",
    );
  }
  const taxSummary = sections ? invoiceTaxSummary({ ...terms, currency, sections }) : null;
  const amount = taxSummary
    ? taxSummary.totalGross
    : sections
      ? createMoney(
          sections.reduce(
            (total, section) => total + sectionAmount(section, currency).minorUnits,
            0n,
          ),
          currency,
        )
      : parseMoney(terms.amount, currency);
  if (amount.minorUnits <= 0n) {
    throw new InvoiceValidationError(
      "amount-nonpositive",
      `Enter an amount greater than ${zeroAmountLabel(currency)}.`,
      { currency },
    );
  }
  if (!calendarDate(terms.issueDate))
    throw new InvoiceValidationError("issue-date-invalid", "Enter a valid issue date.");
  if (!calendarDate(terms.dueDate) || terms.dueDate < terms.issueDate) {
    throw new InvoiceValidationError(
      "due-date-before-issue",
      "Enter a due date on or after the issue date.",
    );
  }
  return {
    customer: terms.customer.trim(),
    ...(buyer ? { buyer } : {}),
    ...(seller ? { seller } : {}),
    description: terms.description.trim(),
    amount: sections ? moneyDecimal(amount) : terms.amount,
    ...(taxSummary
      ? {
          netAmount: moneyDecimal(taxSummary.totalNet),
          taxAmount: moneyDecimal(taxSummary.totalTax),
        }
      : {}),
    currency,
    issueDate: terms.issueDate,
    dueDate: terms.dueDate,
    ...(sections ? { sections } : {}),
  };
}

export function validateInvoiceForIssue(terms: InvoiceTerms): InvoiceTerms {
  const validated = validateInvoiceTerms(terms);
  validateInvoiceParties(validated);
  return validated;
}

export function sameInvoiceTerms(first: InvoiceTerms, second: InvoiceTerms): boolean {
  return (
    first.customer === second.customer &&
    first.buyer?.id === second.buyer?.id &&
    sameBillingParty(first.buyer, second.buyer) &&
    sameBillingParty(first.seller, second.seller) &&
    first.description === second.description &&
    first.amount === second.amount &&
    first.netAmount === second.netAmount &&
    first.taxAmount === second.taxAmount &&
    invoiceCurrency(first) === invoiceCurrency(second) &&
    first.issueDate === second.issueDate &&
    first.dueDate === second.dueDate &&
    sameSections(first.sections, second.sections)
  );
}

function sameLineTax(
  first: InvoiceLineTax | undefined,
  second: InvoiceLineTax | undefined,
): boolean {
  if (first === undefined || second === undefined) return first === second;
  return (
    first.rateId === second.rateId &&
    first.code === second.code &&
    first.name === second.name &&
    first.percentage === second.percentage &&
    first.treatment === second.treatment
  );
}

function sameSections(first: InvoiceSection[] | undefined, second: InvoiceSection[] | undefined) {
  if (first === undefined || second === undefined) return first === second;
  return (
    first.length === second.length &&
    first.every((section, index) => {
      const other = second[index];
      return (
        other !== undefined &&
        section.id === other.id &&
        section.title === other.title &&
        section.lines.length === other.lines.length &&
        section.lines.every((line, lineIndex) => {
          const otherLine = other.lines[lineIndex];
          return (
            otherLine !== undefined &&
            line.id === otherLine.id &&
            line.description === otherLine.description &&
            line.quantity === otherLine.quantity &&
            line.unit === otherLine.unit &&
            line.rate === otherLine.rate &&
            sameLineTax(line.tax, otherLine.tax)
          );
        })
      );
    })
  );
}

export function issueInvoice(invoice: Invoice, expected: InvoiceTerms, now: Date): Invoice {
  if (!sameInvoiceTerms(invoice, expected)) {
    throw new InvoiceValidationError(
      "invoice-changed",
      "The invoice changed. Review its terms before issuing it.",
    );
  }
  if (invoice.issuedAt) return invoice;
  const terms = validateInvoiceForIssue(invoice);
  if (
    terms.amount !== expected.amount ||
    terms.netAmount !== expected.netAmount ||
    terms.taxAmount !== expected.taxAmount
  ) {
    throw new InvoiceValidationError(
      "invoice-changed",
      "The invoice changed. Review its terms before issuing it.",
    );
  }
  return Object.freeze({ ...terms, issuedAt: now.toISOString() });
}

export function canMatchInvoicePayment(
  invoice: Pick<Invoice, "amount" | "currency" | "issuedAt" | "payment" | "issueDate">,
  receipt: { amount: Money; date: string },
): boolean {
  const total = parseMoney(invoice.amount, invoiceCurrency(invoice));
  return Boolean(
    invoice.issuedAt &&
      !invoice.payment &&
      receipt.amount.currency === total.currency &&
      receipt.amount.minorUnits === total.minorUnits &&
      receipt.amount.minorUnits > 0n &&
      receipt.date >= invoice.issueDate,
  );
}

export function invoiceTotals(
  invoice: Invoice,
  asOf: string,
): {
  issuedIncome: Money;
  outstanding: Money;
  overdue: Money;
  status: "draft" | "paid" | "overdue" | "unpaid";
} {
  const currency = invoiceCurrency(invoice);
  const zero = createMoney(0n, currency);
  const issuedGross = invoice.issuedAt ? parseMoney(invoice.amount, currency) : zero;
  const issuedIncome = invoice.issuedAt ? invoiceNetAmount(invoice) : zero;
  const outstanding = invoice.payment ? zero : issuedGross;
  const overdue = invoice.dueDate < asOf ? outstanding : zero;
  const status = !invoice.issuedAt
    ? "draft"
    : invoice.payment
      ? "paid"
      : invoice.dueDate < asOf
        ? "overdue"
        : "unpaid";
  return { issuedIncome, outstanding, overdue, status };
}
