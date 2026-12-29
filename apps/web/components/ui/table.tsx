"use client";

import Link from "next/link";
import type { ComponentProps, HTMLAttributes, TdHTMLAttributes, ThHTMLAttributes } from "react";

import { cn } from "@/lib/utils";

export type TableProps = HTMLAttributes<HTMLTableElement> & {
  /** Classes for the scroll container around the table. */
  containerClassName?: string;
};

/** A compact data table. The container scrolls sideways rather than squeezing columns. */
export function Table({ className, containerClassName, children, ...props }: TableProps) {
  return (
    <div data-slot="table-container" className={cn("min-w-0 overflow-x-auto", containerClassName)}>
      <table
        {...props}
        data-slot="table"
        className={cn("w-full border-collapse text-left text-body", className)}
      >
        {children}
      </table>
    </div>
  );
}

export function TableHeader({ className, ...props }: HTMLAttributes<HTMLTableSectionElement>) {
  return <thead {...props} className={cn("border-b border-border", className)} />;
}

export function TableBody({ className, ...props }: HTMLAttributes<HTMLTableSectionElement>) {
  return <tbody {...props} className={cn("[&_tr:last-child]:border-b-0", className)} />;
}

export type TableRowProps = HTMLAttributes<HTMLTableRowElement> & {
  /** The row whose details are open. Shown with a background tint. */
  selected?: boolean;
  /** The row contains a `TableRowLink` that opens it. */
  interactive?: boolean;
};

export function TableRow({
  selected = false,
  interactive = false,
  className,
  ...props
}: TableRowProps) {
  return (
    <tr
      {...props}
      data-slot="table-row"
      data-selected={selected || undefined}
      className={cn(
        "border-b border-border transition-colors",
        interactive && "relative hover:bg-subtle",
        selected && "bg-selection hover:bg-selection",
        className,
      )}
    />
  );
}

type CellAlign = "start" | "end";

export type TableHeadProps = Omit<ThHTMLAttributes<HTMLTableCellElement>, "align"> & {
  align?: CellAlign;
};

export function TableHead({ align = "start", className, scope = "col", ...props }: TableHeadProps) {
  return (
    <th
      {...props}
      scope={scope}
      className={cn(
        "px-3 py-2.5 text-caption font-medium whitespace-nowrap text-muted-foreground first:pl-5 last:pr-5",
        align === "end" ? "text-right" : "text-left",
        className,
      )}
    />
  );
}

export type TableCellProps = Omit<TdHTMLAttributes<HTMLTableCellElement>, "align"> & {
  /** `end` right-aligns with tabular figures, for amounts and counts. */
  align?: CellAlign;
};

export function TableCell({ align = "start", className, ...props }: TableCellProps) {
  return (
    <td
      {...props}
      className={cn(
        "px-3 py-2.5 align-middle first:pl-5 last:pr-5",
        align === "end" && "text-right whitespace-nowrap tabular-nums",
        className,
      )}
    />
  );
}

export type TableRowLinkProps = ComponentProps<typeof Link> & {
  /** Marks the row whose details are open. */
  current?: boolean;
};

/**
 * The row's main link. It stretches over the whole row so a click anywhere opens it, while
 * keyboard users still reach one link per row. Put it in an `interactive` row.
 */
export function TableRowLink({ current = false, className, ...props }: TableRowLinkProps) {
  return (
    <Link
      {...props}
      data-slot="table-row-link"
      aria-current={current ? "true" : undefined}
      className={cn(
        "font-medium text-foreground no-underline outline-none after:absolute after:inset-0 after:content-[''] focus-visible:outline-none focus-visible:after:rounded-sm focus-visible:after:ring-2 focus-visible:after:ring-focus focus-visible:after:ring-inset",
        className,
      )}
    />
  );
}
