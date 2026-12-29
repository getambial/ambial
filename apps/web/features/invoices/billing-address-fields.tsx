import { t } from "@/i18n";
import { getCountryFieldSpec, resolveAddressCountryCode } from "@/lib/country-packs";
import type { BillingParty } from "@ambial/core/invoices";
import { useId } from "react";
import { TextField } from "@/components/ui";

export function BillingAddressFields({
  draft,
  update,
}: {
  draft: BillingParty;
  update: (
    key: "addressLine1" | "addressLine2" | "city" | "postalCode" | "country",
    value: string,
  ) => void;
}) {
  const id = useId();
  const postcodeSpec = getCountryFieldSpec(
    resolveAddressCountryCode(draft.country),
    "postcode",
    "party-address",
  );
  return (
    <>
      <TextField
        id={`${id}-address-line-1`}
        label={t("invoices.addressLine1")}
        placeholder={t("invoices.addressLine1Placeholder")}
        autoComplete="address-line1"
        value={draft.addressLine1}
        onChange={(event) => update("addressLine1", event.currentTarget.value)}
      />
      <TextField
        id={`${id}-address-line-2`}
        label={t("invoices.addressLine2")}
        placeholder={t("invoices.addressLine2Placeholder")}
        autoComplete="address-line2"
        value={draft.addressLine2}
        onChange={(event) => update("addressLine2", event.currentTarget.value)}
      />
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          id={`${id}-city`}
          label={t("invoices.townOrCity")}
          placeholder={t("invoices.cityPlaceholder")}
          autoComplete="address-level2"
          value={draft.city}
          onChange={(event) => update("city", event.currentTarget.value)}
        />
        <TextField
          id={`${id}-postal-code`}
          label={t("invoices.postcode")}
          placeholder={postcodeSpec?.placeholder ?? t("invoices.postcodePlaceholder")}
          autoComplete="postal-code"
          value={draft.postalCode}
          onChange={(event) => update("postalCode", event.currentTarget.value)}
        />
      </div>
      <TextField
        id={`${id}-country`}
        label={t("invoices.country")}
        placeholder={t("invoices.unitedKingdom")}
        autoComplete="country-name"
        value={draft.country}
        onChange={(event) => update("country", event.currentTarget.value)}
      />
    </>
  );
}
