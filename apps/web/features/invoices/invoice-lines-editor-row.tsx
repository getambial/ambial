"use client";

import { t } from "@/i18n";

import { type InvoiceLine, lineAmount } from "@ambial/core/invoices";
import { createMoney, currencySymbols, type Currency, moneyDecimal } from "@ambial/core/money";
import type { TaxRate } from "@ambial/core/tax";
import { ArrowDown, ArrowUp, MoreHorizontal, Trash2 } from "lucide-react";
import { useId, useState } from "react";

import { MoneyAmount } from "@/components/money/money-amount";
import type { ButtonSize } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { Menu, MenuItem, MenuSeparator } from "@/components/ui/menu";
import { NativeSelect } from "@/components/ui/native-select";
import { toInvoiceLineTax } from "@/lib/vat";

export function InvoiceEditorActions({
  label,
  size = "xs",
  first,
  last,
  onMove,
  onRemove,
  object,
  onAddUnit,
}: {
  label: string;
  size?: ButtonSize;
  first: boolean;
  last: boolean;
  onMove: (direction: -1 | 1) => void;
  onRemove: () => void;
  object: "line" | "section";
  onAddUnit?: () => void;
}) {
  return (
    <Menu
      align="end"
      trigger={
        <IconButton label={label} size={size}>
          <MoreHorizontal aria-hidden="true" />
        </IconButton>
      }
    >
      {onAddUnit ? <MenuItem onSelect={onAddUnit}>{t("invoices.addUnit")}</MenuItem> : null}
      <MenuItem icon={<ArrowUp />} disabled={first} onSelect={() => onMove(-1)}>
        {t("invoices.moveUp", { object })}
      </MenuItem>
      <MenuItem icon={<ArrowDown />} disabled={last} onSelect={() => onMove(1)}>
        {t("invoices.moveDown", { object })}
      </MenuItem>
      <MenuSeparator />
      <MenuItem icon={<Trash2 />} onSelect={onRemove}>
        {t("invoices.removeObject", { object })}
      </MenuItem>
    </Menu>
  );
}

function amountFor(line: InvoiceLine, currency: Currency) {
  try {
    return lineAmount(line, currency);
  } catch {
    return null;
  }
}

export function InvoiceEditorLine({
  currency = "GBP",
  line,
  position,
  sectionName,
  first,
  last,
  vatRates = [],
  showVat = vatRates.length > 0,
  onChange,
  onMove,
  onRemove,
}: {
  currency?: Currency;
  line: InvoiceLine;
  position: number;
  sectionName: string;
  first: boolean;
  last: boolean;
  vatRates?: readonly TaxRate[];
  showVat?: boolean;
  onChange: (patch: Partial<InvoiceLine>) => void;
  onMove: (direction: -1 | 1) => void;
  onRemove: () => void;
}) {
  const errorId = useId();
  const [editingUnit, setEditingUnit] = useState(false);
  const showUnit = editingUnit || Boolean(line.unit);
  const name = t("invoices.lineName", { position, sectionName });
  const amount = amountFor(line, currency);
  const quantityInvalid = amountFor({ ...line, rate: "0" }, currency) === null;
  const rateInvalid = amountFor({ ...line, quantity: "1" }, currency) === null;
  const labelClass =
    "mb-1 block text-caption text-muted-foreground @min-[720px]/invoice-lines:sr-only";

  return (
    <div className="border-b border-border/60 px-4 py-4 @min-[720px]/invoice-lines:py-2">
      <div
        className={
          showVat
            ? "grid grid-cols-3 items-start gap-3 @min-[720px]/invoice-lines:grid-cols-[minmax(0,1fr)_108px_84px_136px_96px_36px] @min-[720px]/invoice-lines:items-center @min-[720px]/invoice-lines:gap-2.5"
            : "grid grid-cols-3 items-start gap-3 @min-[720px]/invoice-lines:grid-cols-[minmax(0,1fr)_120px_100px_120px_36px] @min-[720px]/invoice-lines:items-center"
        }
      >
        <label
          htmlFor={`${errorId}-description`}
          className="col-span-3 min-w-0 @min-[720px]/invoice-lines:col-span-1"
        >
          <span className={labelClass}>
            {t("invoices.description")}
            <span className="sr-only">, {name}</span>
          </span>
          <Input
            id={`${errorId}-description`}
            data-editor-focus={`line-${line.id}`}
            value={line.description.replace(/\r?\n|\r/g, " ")}
            placeholder={t("invoices.describeTheWorkOrItem")}
            onChange={(event) => onChange({ description: event.currentTarget.value })}
            className="px-2"
          />
        </label>
        <div className="col-span-2 min-w-0 @min-[720px]/invoice-lines:col-span-1">
          <label htmlFor={`${errorId}-quantity`} className={labelClass}>
            {t("invoices.quantity")}
            <span className="sr-only">, {name}</span>
          </label>
          <div className="flex items-center">
            <Input
              id={`${errorId}-quantity`}
              value={line.quantity}
              inputMode="decimal"
              placeholder="1"
              aria-invalid={quantityInvalid || undefined}
              aria-describedby={quantityInvalid ? errorId : undefined}
              onChange={(event) => onChange({ quantity: event.currentTarget.value })}
              className={`px-2 tabular-nums ${showUnit ? "w-12 shrink-0 rounded-r-none" : "w-full"}`}
            />
            {showUnit ? (
              <Input
                id={`${errorId}-unit`}
                aria-label={t("invoices.unitLabel", { name })}
                value={line.unit}
                placeholder={t("invoices.unit")}
                onFocus={() => setEditingUnit(true)}
                onBlur={() => {
                  if (!line.unit.trim()) onChange({ unit: "" });
                  setEditingUnit(false);
                }}
                onChange={(event) => onChange({ unit: event.currentTarget.value })}
                className="min-w-0 max-w-24 rounded-l-none border-l-0 px-2 text-muted-foreground"
              />
            ) : null}
          </div>
        </div>
        <label htmlFor={`${errorId}-rate`} className="min-w-0">
          <span className={labelClass}>
            {t("invoices.rateCurrency", { symbol: currencySymbols[currency] })}
            <span className="sr-only">, {name}</span>
          </span>
          <Input
            id={`${errorId}-rate`}
            value={line.rate}
            inputMode="decimal"
            placeholder={moneyDecimal(createMoney(0n, currency))}
            aria-invalid={rateInvalid || undefined}
            aria-describedby={rateInvalid ? errorId : undefined}
            onChange={(event) => onChange({ rate: event.currentTarget.value })}
            className="px-2 text-right tabular-nums"
          />
        </label>
        {showVat ? (
          <label
            htmlFor={`${errorId}-vat`}
            className="col-span-3 min-w-0 @min-[720px]/invoice-lines:col-span-1"
          >
            <span className={labelClass}>
              {t("invoices.vatRate")}
              <span className="sr-only">, {name}</span>
            </span>
            <NativeSelect
              id={`${errorId}-vat`}
              value={line.tax?.rateId ?? ""}
              onChange={(event) => {
                const selected = vatRates.find((rate) => rate.id === event.currentTarget.value);
                onChange({ tax: selected ? toInvoiceLineTax(selected) : undefined });
              }}
              className="px-2 text-caption"
            >
              <option value="">{t("invoices.noVat")}</option>
              {line.tax && !vatRates.some((rate) => rate.id === line.tax?.rateId) ? (
                <option value={line.tax.rateId}>{line.tax.name}</option>
              ) : null}
              {vatRates.map((rate) => (
                <option key={rate.id} value={rate.id}>
                  {rate.name}
                </option>
              ))}
            </NativeSelect>
          </label>
        ) : null}
        <div className="col-span-2 flex min-h-10 flex-wrap items-center justify-between gap-2 text-body @min-[720px]/invoice-lines:col-span-1 @min-[720px]/invoice-lines:justify-end">
          <span className="text-caption text-muted-foreground @min-[720px]/invoice-lines:sr-only">
            {t("invoices.amount")}
          </span>
          <span className="whitespace-nowrap font-medium">
            {amount ? <MoneyAmount value={amount} /> : t("invoices.incomplete")}
          </span>
        </div>
        <div className="flex min-h-10 items-center justify-end @min-[720px]/invoice-lines:justify-center">
          <InvoiceEditorActions
            label={t("invoices.actionsFor", { name })}
            size="sm"
            first={first}
            last={last}
            onMove={onMove}
            onRemove={onRemove}
            onAddUnit={
              showUnit
                ? undefined
                : () => {
                    setEditingUnit(true);
                    requestAnimationFrame(() =>
                      document.getElementById(`${errorId}-unit`)?.focus(),
                    );
                  }
            }
            object="line"
          />
        </div>
      </div>
      {!amount ? (
        <p id={errorId} className="mt-2 text-caption text-muted-foreground">
          {t("invoices.invalidLineHelp")}
        </p>
      ) : null}
    </div>
  );
}
