import type { HTMLAttributes } from "react";

import { cn } from "@/lib/utils";

export type CardTone = "default" | "warning";

export type CardProps = HTMLAttributes<HTMLElement> & {
  as?: "div" | "section" | "article";
  tone?: CardTone;
};

/** A bordered work-surface card with consistent header, body and footer slots. */
export function Card({ as = "section", tone = "default", className, ...props }: CardProps) {
  const Component = as;
  return (
    <Component
      {...props}
      data-slot="card"
      className={cn(
        "min-w-0 overflow-hidden rounded-lg border",
        tone === "warning"
          ? "border-warning/25 bg-warning-soft/50"
          : "border-border bg-card shadow-surface",
        className,
      )}
    />
  );
}

export type CardHeaderProps = HTMLAttributes<HTMLDivElement> & {
  tone?: CardTone;
};

/** Fixed 48px card header bar so neighbouring cards align cleanly. */
export function CardHeader({ tone = "default", className, ...props }: CardHeaderProps) {
  return (
    <div
      {...props}
      data-slot="card-header"
      className={cn(
        "flex h-12 items-center justify-between gap-3 border-b px-5",
        tone === "warning" ? "border-warning/15" : "border-border",
        className,
      )}
    />
  );
}

export function CardTitle({ className, ...props }: HTMLAttributes<HTMLHeadingElement>) {
  return (
    <h2
      {...props}
      data-slot="card-title"
      className={cn("text-body font-medium text-foreground", className)}
    />
  );
}

export function CardBody({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div {...props} data-slot="card-body" className={cn("p-5", className)} />;
}

export function CardFooter({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      {...props}
      data-slot="card-footer"
      className={cn("border-t border-border/70 bg-subtle/50 px-5 py-3", className)}
    />
  );
}
