"use client";

import { t } from "@/i18n";

import { type InvoiceSection, invoiceTaxSummary, sectionAmount } from "@ambial/core/invoices";
import {
  addMoney,
  createMoney,
  currencySymbols,
  type Currency,
  moneyDecimal,
} from "@ambial/core/money";
import type { TaxRate } from "@ambial/core/tax";
import { Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { MoneyAmount } from "@/components/money/money-amount";
import { Button } from "@/components/ui/button";
import { Card, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { toInvoiceLineTax } from "@/lib/vat";
import { InvoiceEditorActions, InvoiceEditorLine } from "./invoice-lines-editor-row";

export type InvoiceLinesEditorProps = {
  currency?: Currency;
  sections: InvoiceSection[];
  vatRates?: readonly TaxRate[];
  vatEligible?: boolean;
  onChange: (sections: InvoiceSection[]) => void;
};

function move<T>(items: T[], index: number, direction: -1 | 1): T[] {
  const destination = index + direction;
  if (destination < 0 || destination >= items.length) return items;
  const result = [...items];
  const [item] = result.splice(index, 1);
  if (item === undefined) return items;
  result.splice(destination, 0, item);
  return result;
}

function totalFor(section: InvoiceSection, currency: Currency) {
  try {
    return sectionAmount(section, currency);
  } catch {
    return null;
  }
}

export function InvoiceLinesEditor({
  currency = "GBP",
  sections,
  vatRates = [],
  vatEligible = vatRates.length > 0,
  onChange,
}: InvoiceLinesEditorProps) {
  const root = useRef<HTMLDivElement>(null);
  const [focusTarget, setFocusTarget] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const allLines = sections.flatMap((section) => section.lines);
  const hasExistingTax = allLines.some((line) => Boolean(line.tax));
  const hasMixedTax = hasExistingTax && allLines.some((line) => !line.tax);
  const showVat = vatEligible || hasExistingTax;
  const defaultRate = vatEligible
    ? (vatRates.find((rate) => rate.treatment === "standard") ?? vatRates[0])
    : undefined;
  const totals = sections.map((section) => totalFor(section, currency));
  const netTotal = totals.every((amount) => amount !== null)
    ? addMoney(createMoney(0n, currency), ...totals)
    : null;
  let taxSummary = null;
  if (netTotal && hasExistingTax && !hasMixedTax) {
    try {
      taxSummary = invoiceTaxSummary({
        customer: "",
        description: "",
        amount: moneyDecimal(createMoney(0n, currency)),
        currency,
        issueDate: "2026-01-01",
        dueDate: "2026-01-01",
        sections,
      });
    } catch {
      taxSummary = null;
    }
  }
  const total = hasMixedTax
    ? null
    : hasExistingTax
      ? taxSummary
        ? taxSummary.totalGross
        : null
      : netTotal;

  useEffect(() => {
    if (!focusTarget) return;
    const frame = requestAnimationFrame(() => {
      const target = Array.from(
        root.current?.querySelectorAll<HTMLElement>("[data-editor-focus]") ?? [],
      ).find((element) => element.dataset.editorFocus === focusTarget);
      target?.focus();
      setFocusTarget(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [focusTarget]);

  function patchSection(id: string, patch: Partial<InvoiceSection>) {
    onChange(sections.map((section) => (section.id === id ? { ...section, ...patch } : section)));
  }

  function addSection() {
    const section: InvoiceSection = {
      id: crypto.randomUUID(),
      title: "",
      lines: [],
    };
    onChange([...sections, section]);
    setFocusTarget(`section-${section.id}`);
    setAnnouncement(t("invoices.sectionAdded"));
  }

  function addLine(section: InvoiceSection) {
    const line = {
      id: crypto.randomUUID(),
      description: "",
      quantity: "1",
      unit: "",
      rate: "",
      ...(defaultRate ? { tax: toInvoiceLineTax(defaultRate) } : {}),
    };
    patchSection(section.id, { lines: [...section.lines, line] });
    setFocusTarget(`line-${line.id}`);
    setAnnouncement(
      t("invoices.lineAdded", { section: section.title || t("invoices.untitledSection") }),
    );
  }

  return (
    <div ref={root} className="@container/invoice-lines min-w-0">
      <Card as="div">
        <CardHeader>
          <CardTitle>{t("invoices.sectionsAndLines")}</CardTitle>
        </CardHeader>
        <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {announcement}
        </p>
        {sections.length === 0 ? (
          <p className="px-5 py-8 text-body text-muted-foreground">
            {t("invoices.emptySectionsHelp")}
          </p>
        ) : null}
        {sections.map((section, sectionIndex) => {
          const name = section.title || t("invoices.sectionNumber", { position: sectionIndex + 1 });
          const sectionTotal = totals[sectionIndex];
          return (
            <section
              key={section.id}
              aria-label={name}
              className={sectionIndex > 0 ? "border-t border-border" : undefined}
            >
              <div className="flex h-12 items-center gap-2 border-b border-border/70 bg-subtle/80 px-3">
                <Input
                  data-editor-focus={`section-${section.id}`}
                  aria-label={t("invoices.sectionNameLabel", { position: sectionIndex + 1 })}
                  placeholder={t("invoices.sectionName")}
                  value={section.title}
                  onChange={(event) =>
                    patchSection(section.id, { title: event.currentTarget.value })
                  }
                  className="h-8 min-h-8 border-transparent bg-transparent px-2 font-medium hover:border-input"
                />
                <InvoiceEditorActions
                  label={t("invoices.sectionActions", { name })}
                  first={sectionIndex === 0}
                  last={sectionIndex === sections.length - 1}
                  onMove={(direction) => {
                    onChange(move(sections, sectionIndex, direction));
                    setAnnouncement(
                      t("invoices.sectionMoved", {
                        name,
                        direction: direction === -1 ? "up" : "down",
                      }),
                    );
                  }}
                  onRemove={() => {
                    onChange(sections.filter((item) => item.id !== section.id));
                    const next = sections[sectionIndex + 1] ?? sections[sectionIndex - 1];
                    setFocusTarget(next ? `section-${next.id}` : "add-section");
                    setAnnouncement(t("invoices.sectionRemoved", { name }));
                  }}
                  object="section"
                />
              </div>
              <div
                className={
                  showVat
                    ? "hidden grid-cols-[minmax(0,1fr)_108px_84px_136px_96px_36px] gap-2.5 border-b border-border/60 px-4 pt-3 pb-2 text-caption text-muted-foreground @min-[720px]/invoice-lines:grid"
                    : "hidden grid-cols-[minmax(0,1fr)_120px_100px_120px_36px] gap-3 border-b border-border/60 px-4 pt-3 pb-2 text-caption text-muted-foreground @min-[720px]/invoice-lines:grid"
                }
                aria-hidden="true"
              >
                <span>{t("invoices.description")}</span>
                <span>{t("invoices.quantity")}</span>
                <span className="text-right">
                  {t("invoices.rateCurrency", { symbol: currencySymbols[currency] })}
                </span>
                {showVat ? <span>{t("invoices.vatRate")}</span> : null}
                <span className="text-right">{t("invoices.amount")}</span>
                <span />
              </div>
              <div>
                {section.lines.map((line, lineIndex) => (
                  <InvoiceEditorLine
                    key={line.id}
                    currency={currency}
                    line={line}
                    position={lineIndex + 1}
                    sectionName={name}
                    first={lineIndex === 0}
                    last={lineIndex === section.lines.length - 1}
                    vatRates={vatRates}
                    showVat={showVat}
                    onChange={(patch) =>
                      patchSection(section.id, {
                        lines: section.lines.map((item) =>
                          item.id === line.id ? { ...item, ...patch } : item,
                        ),
                      })
                    }
                    onMove={(direction) => {
                      patchSection(section.id, {
                        lines: move(section.lines, lineIndex, direction),
                      });
                      setAnnouncement(
                        t("invoices.lineMoved", {
                          position: lineIndex + 1,
                          name,
                          direction: direction === -1 ? "up" : "down",
                        }),
                      );
                    }}
                    onRemove={() => {
                      patchSection(section.id, {
                        lines: section.lines.filter((item) => item.id !== line.id),
                      });
                      const next = section.lines[lineIndex + 1] ?? section.lines[lineIndex - 1];
                      setFocusTarget(next ? `line-${next.id}` : `add-line-${section.id}`);
                      setAnnouncement(t("invoices.lineRemoved", { position: lineIndex + 1, name }));
                    }}
                  />
                ))}
              </div>
              {section.lines.length === 0 ? (
                <p className="px-5 py-5 text-caption text-muted-foreground">
                  {t("invoices.noLinesInThisSection")}
                </p>
              ) : null}
              <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <Button
                  variant="ghost"
                  size="xs"
                  shape="rounded"
                  data-editor-focus={`add-line-${section.id}`}
                  leadingIcon={<Plus />}
                  aria-label={t("invoices.addLineTo", { name })}
                  onClick={() => addLine(section)}
                >
                  {t("invoices.addLine")}
                </Button>
                <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1 text-caption">
                  <span className="text-muted-foreground">{t("invoices.sectionTotal")}</span>
                  <span className="font-medium text-foreground tabular-nums">
                    {sectionTotal ? <MoneyAmount value={sectionTotal} /> : t("invoices.incomplete")}
                  </span>
                </div>
              </div>
            </section>
          );
        })}
        <CardFooter className="flex flex-wrap items-center justify-between gap-4 border-border py-4">
          <Button
            variant="ghost"
            data-editor-focus="add-section"
            size="xs"
            shape="rounded"
            leadingIcon={<Plus />}
            onClick={addSection}
          >
            {t("invoices.addSection")}
          </Button>
          <div className="grid justify-items-end gap-1">
            {taxSummary ? (
              <>
                <div className="flex items-baseline gap-4 text-caption text-muted-foreground tabular-nums">
                  <span>{t("invoices.subtotalExVat")}</span>
                  <span className="font-medium text-foreground">
                    <MoneyAmount value={taxSummary.totalNet} />
                  </span>
                </div>
                {taxSummary.byRate
                  .filter((group) => group.tax.minorUnits > 0n)
                  .map((group) => (
                    <div
                      key={group.rate.id}
                      className="flex items-baseline gap-4 text-caption text-muted-foreground tabular-nums"
                    >
                      <span>
                        {t("invoices.vatTotal")} · {group.rate.name}
                      </span>
                      <span className="font-medium text-foreground">
                        <MoneyAmount value={group.tax} />
                      </span>
                    </div>
                  ))}
                {taxSummary.totalTax.minorUnits === 0n ? (
                  <div className="flex items-baseline gap-4 text-caption text-muted-foreground tabular-nums">
                    <span>{t("invoices.vatTotal")}</span>
                    <span className="font-medium text-foreground">
                      <MoneyAmount value={taxSummary.totalTax} />
                    </span>
                  </div>
                ) : null}
              </>
            ) : null}
            <div className="flex items-baseline gap-4">
              <span className="text-body font-medium text-muted-foreground">
                {taxSummary ? t("invoices.totalIncVat") : t("invoices.invoiceTotal")}
              </span>
              <output
                aria-label={t("invoices.invoiceTotal")}
                className="text-title font-medium tracking-[-0.02em] text-foreground tabular-nums"
              >
                {total ? <MoneyAmount value={total} /> : t("invoices.incomplete")}
              </output>
            </div>
          </div>
        </CardFooter>
        {!total ? (
          <p className="border-t border-border/70 bg-subtle/30 px-5 py-2.5 text-caption text-muted-foreground">
            {hasMixedTax ? t("invoices.mixedTaxTotalHelp") : t("invoices.incompleteTotalHelp")}
          </p>
        ) : null}
      </Card>
    </div>
  );
}
