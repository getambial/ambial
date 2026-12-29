import type { BillingParty } from "@ambial/core/invoices";

export function missingBillingAddressField(party: BillingParty) {
  for (const [field, description] of [
    ["addressLine1", "address"],
    ["city", "city"],
    ["postalCode", "postal code"],
    ["country", "country"],
  ] as const) {
    if (!party[field].trim()) return description;
  }
}
