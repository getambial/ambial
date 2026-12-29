import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

export type SummaryItem = {
  label: ReactNode;
  value: ReactNode;
  /** Draws attention to a total or a result. */
  emphasis?: boolean;
};

export type SummaryListProps = {
  items: readonly SummaryItem[];
  className?: string;
};

/** Label and value pairs, such as the fields of a statement line. Values align right. */
export function SummaryList({ items, className }: SummaryListProps) {
  return (
    <dl data-slot="summary-list" className={cn("m-0 grid gap-2", className)}>
      {items.map((item, index) => (
        <div
          // Items are static per render; labels can be elements, so the index is the stable key.
          // biome-ignore lint/suspicious/noArrayIndexKey: label nodes are not guaranteed to be strings.
          key={index}
          className={cn(
            "flex min-w-0 items-baseline justify-between gap-4",
            item.emphasis && "border-t border-border pt-2 font-medium",
          )}
        >
          <dt className={cn("shrink-0 text-muted-foreground", item.emphasis && "text-foreground")}>
            {item.label}
          </dt>
          <dd className="m-0 min-w-0 text-right break-words tabular-nums">{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}
