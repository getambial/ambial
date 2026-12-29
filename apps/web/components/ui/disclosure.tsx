"use client";

import { ChevronDown } from "lucide-react";
import type { DetailsHTMLAttributes, ReactNode } from "react";

import { cn } from "@/lib/utils";

export type DisclosureVariant = "default" | "stage";

export type DisclosureProps = Omit<
  DetailsHTMLAttributes<HTMLDetailsElement>,
  "title" | "onToggle"
> & {
  title: ReactNode;
  icon?: ReactNode;
  variant?: DisclosureVariant;
  /** Controls the disclosure; omit to let it manage itself. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
};

/** A collapsible card section with a fixed 48px summary bar. */
export function Disclosure({
  title,
  icon,
  variant = "default",
  open,
  onOpenChange,
  className,
  children,
  ...props
}: DisclosureProps) {
  return (
    <details
      {...props}
      open={open}
      onToggle={(event) => onOpenChange?.(event.currentTarget.open)}
      className={cn(
        "group min-w-0 overflow-hidden rounded-lg text-body",
        variant === "stage"
          ? "bg-card/70 shadow-[0_0_0_1px_rgb(255_255_255_/_85%),var(--ctx-shadow-surface)] open:bg-card"
          : "border border-border bg-card shadow-surface",
        className,
      )}
    >
      <summary className="flex h-12 cursor-pointer list-none items-center gap-2.5 px-5 font-medium text-foreground [&::-webkit-details-marker]:hidden">
        {icon ? (
          <span className="inline-flex text-muted-foreground [&_svg]:size-4" aria-hidden="true">
            {icon}
          </span>
        ) : null}
        <span className="min-w-0 flex-1">{title}</span>
        <ChevronDown
          className="ml-auto size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180 motion-reduce:transition-none"
          aria-hidden="true"
        />
      </summary>
      <div className={cn(variant === "default" ? "border-t border-border p-5" : "px-5 pb-5")}>
        {children}
      </div>
    </details>
  );
}
