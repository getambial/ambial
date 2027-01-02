import {
  type InvoiceTerms,
  invoiceCurrency,
  invoiceSections,
  invoiceTaxSummary,
  lineAmount,
  sectionAmount,
} from "@ambial/core/invoices";
import { parseMoney } from "@ambial/core/money";

import { t } from "@/i18n";
import { rich } from "@/i18n/rich";
import { MoneyAmount } from "@/components/money/money-amount";

export function InvoiceLinesSummary({ terms }: { terms: InvoiceTerms }) {
  const currency = invoiceCurrency(terms);
  return (
    <div className="grid gap-5 print:block">
      {invoiceSections(terms).map((section) => (
        <section
          key={section.id}
          aria-label={section.title}
          className="min-w-0 overflow-hidden rounded-md border border-border/80 print:mb-4 print:overflow-visible print:rounded-none print:border-0"
        >
          <div className="flex items-baseline justify-between gap-3 border-b border-border/80 bg-subtle/70 px-4 py-2.5 print:break-after-avoid print:border-foreground print:bg-transparent print:px-0 print:py-1.5">
            <h3 className="min-w-0 text-body font-medium break-words text-foreground print:text-caption print:font-semibold print:uppercase print:tracking-wider">
              {section.title}
            </h3>
            <span className="shrink-0 text-body font-medium tabular-nums print:text-caption print:text-muted-foreground">
              <MoneyAmount value={sectionAmount(section, currency)} />
            </span>
          </div>
          <ul className="m-0 list-none divide-y divide-border/60 p-0">
            {section.lines.map((line) => (
              <li
                key={line.id}
                className="flex items-baseline justify-between gap-4 px-4 py-3 print:break-inside-avoid print:px-0 print:py-2"
              >
                <div className="min-w-0">
                  <p className="whitespace-pre-line break-words text-foreground">
                    {line.description}
                  </p>
                  <p className="mt-0.5 text-caption break-words text-muted-foreground tabular-nums">
                    {rich("invoices.quantityRate", {
                      quantity: line.quantity,
                      unit: line.unit,
                      rate: <MoneyAmount value={parseMoney(line.rate, currency)} />,
                    })}
                    {line.tax ? <span> · {line.tax.name}</span> : null}
                  </p>
                </div>
                <span className="shrink-0 font-medium tabular-nums">
                  <MoneyAmount value={lineAmount(line, currency)} />
                </span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

export function InvoiceTotalsBreakdown({ terms }: { terms: InvoiceTerms }) {
  const currency = invoiceCurrency(terms);
  const amount = parseMoney(terms.amount, currency);
  let taxSummary = null;
  try {
    taxSummary = invoiceTaxSummary(terms);
  } catch {
    taxSummary = null;
  }
  if (!taxSummary) {
    return (
      <div className="flex min-w-[min(100%,260px)] max-w-full items-baseline justify-between gap-6 print:border-t print:border-border/70 print:pt-2">
        <span className="text-body font-medium text-foreground">{t("invoices.total")}</span>
        <strong className="shrink-0 text-title font-medium tracking-[-0.02em] tabular-nums">
          <MoneyAmount value={amount} />
        </strong>
      </div>
    );
  }
  const nonZeroGroups = taxSummary.byRate.filter((group) => group.tax.minorUnits > 0n);
  return (
    <dl className="m-0 grid min-w-[min(100%,260px)] max-w-full gap-1.5 text-body tabular-nums">
      <div className="flex items-baseline justify-between gap-6 text-muted-foreground">
        <dt>{t("invoices.subtotalExVat")}</dt>
        <dd className="m-0 shrink-0 font-medium text-foreground">
          <MoneyAmount value={taxSummary.totalNet} />
        </dd>
      </div>
      {nonZeroGroups.length > 0 ? (
        nonZeroGroups.map((group) => (
          <div
            key={group.rate.id}
            className="flex items-baseline justify-between gap-6 text-muted-foreground"
          >
            <dt>
              {t("invoices.vatTotal")} · {group.rate.name}
            </dt>
            <dd className="m-0 shrink-0 font-medium text-foreground">
              <MoneyAmount value={group.tax} />
            </dd>
          </div>
        ))
      ) : (
        <div className="flex items-baseline justify-between gap-6 text-muted-foreground">
          <dt>{t("invoices.vatTotal")}</dt>
          <dd className="m-0 shrink-0 font-medium text-foreground">
            <MoneyAmount value={taxSummary.totalTax} />
          </dd>
        </div>
      )}
      <div className="mt-1 flex items-baseline justify-between gap-6 border-t border-border/70 pt-2">
        <dt className="font-medium text-foreground">{t("invoices.totalIncVat")}</dt>
        <dd className="m-0 shrink-0 text-title font-medium tracking-[-0.02em] text-foreground">
          <MoneyAmount value={amount} />
        </dd>
      </div>
    </dl>
  );
}
