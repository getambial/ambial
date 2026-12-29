"use client";

import { t } from "@/i18n";

import type { BillingParty } from "@ambial/core/invoices";
import { useState } from "react";

import { Dialog } from "@/components/ui";
import { BillingPartyForm } from "./billing-party-form";

export function PartyEditor({
  mode,
  value,
  onClose,
  onSave,
}: {
  mode: "seller" | "add-customer" | "edit-customer";
  value: BillingParty;
  onClose: () => void;
  onSave: (party: BillingParty) => void | Promise<void>;
}) {
  const [pending, setPending] = useState(false);
  return (
    <Dialog
      title={
        mode === "seller"
          ? t("invoices.editSeller")
          : mode === "add-customer"
            ? t("invoices.addCustomer")
            : t("invoices.editCustomer")
      }
      onClose={() => {
        if (!pending) onClose();
      }}
    >
      <BillingPartyForm
        value={value}
        emailLabel={mode === "seller" ? t("invoices.emailForInvoices") : undefined}
        onClose={onClose}
        submitLabel={
          mode === "add-customer" ? t("invoices.addCustomer") : t("invoices.saveDetails")
        }
        onSave={async (party) => {
          setPending(true);
          try {
            await onSave(party);
          } finally {
            setPending(false);
          }
        }}
      />
    </Dialog>
  );
}
