import {
  type InvoiceTerms,
  invoiceCurrency,
  invoiceSections,
  lineAmount,
  sectionAmount,
} from "@ambial/core/invoices";
import { parseMoney } from "@ambial/core/money";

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
          className="min-w-0 overflow-hidden rounded-md border border-border/80 print:mb-4 print:overflow-visible"
        >
          <div className="flex items-baseline justify-between gap-3 border-b border-border/80 bg-subtle/70 px-4 py-2.5 print:break-after-avoid">
            <h3 className="min-w-0 text-body font-medium break-words text-foreground">
              {section.title}
            </h3>
            <span className="shrink-0 text-body font-medium tabular-nums">
              <MoneyAmount value={sectionAmount(section, currency)} />
            </span>
          </div>
          <ul className="m-0 list-none divide-y divide-border/60 p-0">
            {section.lines.map((line) => (
              <li
                key={line.id}
                className="flex items-baseline justify-between gap-4 px-4 py-3 print:break-inside-avoid"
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
