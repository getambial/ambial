"use client";

import { validateAndNormalizePartyAddress } from "@/lib/country-packs";
import { invoiceValidationMessage } from "@/lib/invoice-validation-message";

import { t } from "@/i18n";

import type { BillingParty } from "@ambial/core/invoices";
import { useId, useState } from "react";

import { BillingAddressFields } from "./billing-address-fields";
import { Button, Feedback, TextField } from "@/components/ui";

export function BillingPartyForm({
  submitLabel = t("invoices.saveDetails"),
  nameLabel = t("invoices.name"),
  emailLabel = t("invoices.emailOptional"),
  value,
  onClose,
  onSave,
}: {
  submitLabel?: string;
  nameLabel?: string;
  emailLabel?: string;
  value: BillingParty;
  onClose?: () => void;
  onSave: (party: BillingParty) => void | Promise<void>;
}) {
  const id = useId();
  const [draft, setDraft] = useState(value);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [nameError, setNameError] = useState("");
  function update(key: keyof BillingParty, next: string) {
    setDraft((current) => ({ ...current, [key]: next }));
    if (key === "name") setNameError("");
    setError("");
  }

  return (
    <form
      className="grid gap-4 p-6"
      onSubmit={async (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!draft.name.trim()) {
          setNameError(t("invoices.enterAName"));
          return;
        }
        setPending(true);
        setError("");
        try {
          const normalized = validateAndNormalizePartyAddress({
            ...draft,
            name: draft.name.trim(),
            email: draft.email.trim(),
            addressLine1: draft.addressLine1.trim(),
            addressLine2: draft.addressLine2.trim(),
            city: draft.city.trim(),
            postalCode: draft.postalCode.trim(),
            country: draft.country.trim(),
          });
          await onSave(normalized);
        } catch (reason) {
          setError(invoiceValidationMessage(reason, t("invoices.detailsCouldNotBeSaved")));
        } finally {
          setPending(false);
        }
      }}
    >
      <fieldset disabled={pending} className="m-0 grid min-w-0 gap-4 border-0 p-0">
        <TextField
          id={`${id}-name`}
          label={nameLabel}
          autoComplete="organization"
          required
          value={draft.name}
          error={nameError || undefined}
          onChange={(event) => update("name", event.currentTarget.value)}
        />
        <TextField
          id={`${id}-email`}
          label={emailLabel}
          type="email"
          autoComplete="email"
          value={draft.email}
          onChange={(event) => update("email", event.currentTarget.value)}
        />
        <fieldset className="grid min-w-0 gap-4 border-0 p-0">
          <legend className="mb-3 text-body font-medium">{t("invoices.billingAddress")}</legend>
          <p className="text-caption text-muted-foreground">{t("invoices.billingAddressHelp")} </p>
          <BillingAddressFields draft={draft} update={update} />
        </fieldset>
      </fieldset>
      {error ? <Feedback title={error} tone="danger" /> : null}
      <div className="mt-2 flex flex-wrap justify-end gap-2">
        {onClose ? (
          <Button disabled={pending} onClick={onClose}>
            {t("invoices.cancel")}
          </Button>
        ) : null}
        <Button type="submit" variant="primary" loading={pending}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}
