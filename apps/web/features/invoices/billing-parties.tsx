"use client";

import { t } from "@/i18n";

import type { BillingCustomer, BillingParty } from "@ambial/core/invoices";
import { Check, Pencil, Plus } from "lucide-react";
import { useState } from "react";
import { missingBillingAddressField } from "@/lib/billing-address";

import {
  Button,
  Card,
  CardHeader,
  CardTitle,
  Dialog,
  Disclosure,
  SearchField,
} from "@/components/ui";

import { billingAddressLines, PartyDetails } from "./billing-party-details";
import { PartyEditor } from "./billing-party-editor";

export { PartyDetails } from "./billing-party-details";

const emptyParty: BillingParty = {
  name: "",
  email: "",
  addressLine1: "",
  addressLine2: "",
  city: "",
  postalCode: "",
  country: "",
};

export function BuyerPicker({
  value,
  customers,
  openAddress = false,
  onSelect,
  onSave,
}: {
  value: BillingCustomer;
  customers: BillingCustomer[];
  openAddress?: boolean;
  onSelect: (customer: BillingCustomer) => void;
  onSave: (customer: BillingCustomer) => void | Promise<void>;
}) {
  const [mode, setMode] = useState<"select" | "add" | "edit" | null>(openAddress ? "edit" : null);
  const [query, setQuery] = useState("");
  const matches = customers.filter((customer) =>
    [customer.name, customer.email, ...billingAddressLines(customer)]
      .join(" ")
      .toLocaleLowerCase()
      .includes(query.trim().toLocaleLowerCase()),
  );
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("invoices.billTo")}</CardTitle>
        <Button
          size="xs"
          variant="ghost"
          shape="rounded"
          className="-mr-2.5"
          onClick={() => {
            setQuery("");
            setMode("select");
          }}
        >
          {value.name ? t("invoices.change") : t("invoices.choose")}
        </Button>
      </CardHeader>
      <div className="px-5 py-4">
        {value.name ? (
          <PartyDetails value={value} />
        ) : (
          <p className="text-caption text-muted-foreground">{t("invoices.noCustomerSelected")}</p>
        )}
        {value.name ? (
          <div className="mt-2 -ml-2.5 flex flex-wrap items-center gap-1">
            <Button
              size="xs"
              variant="ghost"
              shape="rounded"
              leadingIcon={<Pencil />}
              onClick={() => setMode("edit")}
            >
              {t("invoices.editCustomer")}
            </Button>
            {missingBillingAddressField(value) ? (
              <Button
                size="xs"
                variant="ghost"
                shape="rounded"
                leadingIcon={<Plus />}
                onClick={() => setMode("edit")}
              >
                {t("invoices.addAddress")}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      {mode === "select" ? (
        <Dialog title={t("invoices.chooseCustomer")} onClose={() => setMode(null)}>
          <div className="grid gap-4 p-6">
            <SearchField
              label={t("invoices.searchCustomers")}
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
            <ul className="m-0 max-h-72 list-none overflow-y-auto rounded-lg border border-border p-1">
              {matches.map((customer) => (
                <li key={customer.id}>
                  <button
                    type="button"
                    className="flex min-h-11 w-full items-center justify-between gap-3 rounded-md px-3 py-2 text-left hover:bg-selection focus-visible:ring-2 focus-visible:ring-focus focus-visible:outline-none"
                    onClick={() => {
                      onSelect(customer);
                      setMode(null);
                    }}
                  >
                    <span className="min-w-0 break-words">
                      <span className="block font-medium">{customer.name}</span>
                      {customer.email ? (
                        <span className="block text-caption text-muted-foreground">
                          {customer.email}
                        </span>
                      ) : null}
                    </span>
                    {customer.id === value.id ? (
                      <>
                        <Check className="size-4 shrink-0 text-foreground" aria-hidden="true" />
                        <span className="sr-only">{t("invoices.selected")}</span>
                      </>
                    ) : null}
                  </button>
                </li>
              ))}
              {matches.length === 0 ? (
                <li className="p-3 text-body text-muted-foreground">
                  {t("invoices.noCustomersFound")}
                </li>
              ) : null}
            </ul>
            <div>
              <Button leadingIcon={<Plus />} onClick={() => setMode("add")}>
                {t("invoices.addCustomer")}
              </Button>
            </div>
          </div>
        </Dialog>
      ) : mode ? (
        <PartyEditor
          mode={mode === "add" ? "add-customer" : "edit-customer"}
          value={mode === "add" ? { ...emptyParty, name: query.trim() } : value}
          onClose={() => setMode(null)}
          onSave={async (party) => {
            await onSave({
              ...party,
              id: mode === "add" || !value.id ? crypto.randomUUID() : value.id,
            });
            setMode(null);
          }}
        />
      ) : null}
    </Card>
  );
}

export function SellerEditor({
  value,
  onSave,
}: {
  value: BillingParty;
  onSave: (party: BillingParty) => void | Promise<void>;
}) {
  const [mode, setMode] = useState<"edit" | null>(null);
  return (
    <Disclosure
      title={
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="shrink-0 text-caption font-normal text-muted-foreground">
            {t("invoices.from")}
          </span>
          <span className="truncate text-body font-medium text-foreground">
            {value.name || t("invoices.yourCompany")}
          </span>
        </span>
      }
    >
      <div className="grid gap-3">
        <PartyDetails value={value} />
        <div className="-ml-2.5 flex flex-wrap items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            shape="rounded"
            leadingIcon={<Pencil />}
            onClick={() => setMode("edit")}
          >
            {t("invoices.editSeller")}
          </Button>
          {missingBillingAddressField(value) ? (
            <Button
              size="xs"
              variant="ghost"
              shape="rounded"
              leadingIcon={<Plus />}
              onClick={() => setMode("edit")}
            >
              {t("invoices.addAddress")}
            </Button>
          ) : null}
        </div>
      </div>
      {mode ? (
        <PartyEditor
          mode="seller"
          value={value}
          onClose={() => setMode(null)}
          onSave={async (party) => {
            await onSave(party);
            setMode(null);
          }}
        />
      ) : null}
    </Disclosure>
  );
}
