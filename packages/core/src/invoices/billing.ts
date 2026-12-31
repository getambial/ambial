import { InvoiceValidationError } from "./validation-error.ts";

export type BillingParty = {
  name: string;
  addressLine1: string;
  addressLine2: string;
  city: string;
  postalCode: string;
  country: string;
  email: string;
  companyNumber?: string;
  vatNumber?: string;
  logoDataUrl?: string;
  accountHolder?: string;
  bankName?: string;
  sortCode?: string;
  accountNumber?: string;
  iban?: string;
  bic?: string;
  paymentInstructions?: string;
  paymentTermsDays?: number;
};

export type BillingCustomer = BillingParty & { id: string };

const partyFields = [
  "name",
  "addressLine1",
  "addressLine2",
  "city",
  "postalCode",
  "country",
  "email",
] as const;

export function isBillingParty(value: unknown): value is BillingParty {
  return (
    typeof value === "object" &&
    value !== null &&
    partyFields.every((field) => field in value && typeof Reflect.get(value, field) === "string")
  );
}

export function isBillingCustomer(value: unknown): value is BillingCustomer {
  return isBillingParty(value) && "id" in value && typeof value.id === "string";
}

function validatedAddress(party: BillingParty): BillingParty {
  if (!isBillingParty(party))
    throw new InvoiceValidationError("billing-details-text", "Enter billing details as text.");
  if (!party.name.trim())
    throw new InvoiceValidationError("company-name-required", "Enter a company name.");
  return Object.freeze({
    name: party.name.trim(),
    addressLine1: party.addressLine1.trim(),
    addressLine2: party.addressLine2.trim(),
    city: party.city.trim(),
    postalCode: party.postalCode.trim(),
    country: party.country.trim(),
    email: party.email.trim(),
  });
}

const profileTextFields = [
  "companyNumber",
  "vatNumber",
  "accountHolder",
  "bankName",
  "sortCode",
  "accountNumber",
  "iban",
  "bic",
  "paymentInstructions",
] as const;

export function validateBillingParty(party: BillingParty): BillingParty {
  const address = validatedAddress(party);
  const profile: Partial<BillingParty> = {};
  for (const field of profileTextFields) {
    const value = party[field];
    if (value !== undefined && typeof value !== "string")
      throw new InvoiceValidationError("company-details-text", "Enter company details as text.");
    if (value?.trim()) profile[field] = value.trim();
  }
  if (party.logoDataUrl !== undefined) {
    if (typeof party.logoDataUrl !== "string") {
      throw new InvoiceValidationError("company-details-text", "Enter company details as text.");
    }
    const logo = party.logoDataUrl.trim();
    if (logo) profile.logoDataUrl = logo;
  }
  if (party.paymentTermsDays !== undefined) {
    if (
      !Number.isInteger(party.paymentTermsDays) ||
      party.paymentTermsDays < 0 ||
      party.paymentTermsDays > 365
    ) {
      throw new InvoiceValidationError(
        "payment-terms-invalid",
        "Enter payment terms from 0 to 365 days.",
      );
    }
    profile.paymentTermsDays = party.paymentTermsDays;
  }
  return Object.freeze({ ...address, ...profile });
}

const customerIdentityFields = ["companyNumber", "vatNumber"] as const;

export function validateBillingCustomer(customer: BillingCustomer): BillingCustomer {
  if (!isBillingCustomer(customer) || !customer.id.trim()) {
    throw new InvoiceValidationError(
      "customer-required",
      "Choose a customer or save a new customer.",
    );
  }
  const identity: Partial<Pick<BillingCustomer, "companyNumber" | "vatNumber">> = {};
  for (const field of customerIdentityFields) {
    const value = customer[field];
    if (value !== undefined && typeof value !== "string") {
      throw new InvoiceValidationError("company-details-text", "Enter company details as text.");
    }
    if (value?.trim()) identity[field] = value.trim();
  }
  return Object.freeze({ ...validatedAddress(customer), ...identity, id: customer.id.trim() });
}

export function sameBillingParty(
  first: BillingParty | undefined,
  second: BillingParty | undefined,
): boolean {
  if (first === undefined || second === undefined) return first === second;
  return (
    partyFields.every((field) => first[field] === second[field]) &&
    profileTextFields.every((field) => (first[field] ?? "") === (second[field] ?? "")) &&
    (first.logoDataUrl ?? "") === (second.logoDataUrl ?? "") &&
    (first.paymentTermsDays ?? 0) === (second.paymentTermsDays ?? 0)
  );
}

function missingBillingAddressField(party: BillingParty) {
  for (const [field, description] of [
    ["addressLine1", "address"],
    ["city", "city"],
    ["postalCode", "postal code"],
    ["country", "country"],
  ] as const) {
    if (!party[field].trim()) return description;
  }
}

export function validateInvoiceParties(terms: {
  buyer?: BillingCustomer;
  seller?: BillingParty;
}): void {
  for (const [label, party] of [
    ["customer", terms.buyer],
    ["company", terms.seller],
  ] as const) {
    if (!party)
      throw new InvoiceValidationError(
        "billing-party-required",
        `Add the ${label} billing details before issuing the invoice.`,
        { party: label },
      );
    const missing = missingBillingAddressField(party);
    if (missing)
      throw new InvoiceValidationError(
        "billing-address-required",
        `Enter the ${label} ${missing}.`,
        { party: label, field: missing === "postal code" ? "postalCode" : missing },
      );
    if ((label === "company" || party.email) && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(party.email)) {
      throw new InvoiceValidationError(
        "billing-email-invalid",
        `Enter a valid ${label} email address.`,
        { party: label },
      );
    }
  }
}
