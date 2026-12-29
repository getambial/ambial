"use client";

import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { cva } from "class-variance-authority";
import Link from "next/link";
import type { ButtonHTMLAttributes, ComponentProps, ReactNode } from "react";

import { cn } from "@/lib/utils";

export type NavItemProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label"> & {
  label: ReactNode;
  icon?: ReactNode;
  count?: number | string;
  active?: boolean;
  /** Icon-only, for a collapsed rail. The label stays available to assistive technology. */
  compact?: boolean;
  /** `page` marks the current view; `filter` marks a pressed filter within a view. */
  kind?: "page" | "filter";
};

const navItemVariants = cva(
  "flex min-h-10 cursor-pointer items-center gap-3 rounded-md border-0 bg-transparent text-left text-body text-muted-foreground transition-colors outline-none hover:bg-selection hover:text-foreground focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-5 [&_svg]:shrink-0 [@media(pointer:coarse)]:min-h-11",
  {
    variants: {
      active: {
        true: "bg-selection font-medium text-foreground hover:bg-selection hover:text-foreground",
        false: null,
      },
      compact: {
        true: "relative size-10 justify-center p-0 [@media(pointer:coarse)]:size-11",
        false: "w-full px-3 py-2",
      },
    },
  },
);

export function NavItem({
  label,
  icon,
  count,
  active = false,
  compact = false,
  kind = "page",
  className,
  type = "button",
  title,
  ...props
}: NavItemProps) {
  return (
    <ButtonPrimitive
      {...props}
      type={type}
      data-slot="nav-item"
      title={title ?? (compact && typeof label === "string" ? label : undefined)}
      className={cn(navItemVariants({ active, compact }), className)}
      aria-current={kind === "page" && active ? "page" : undefined}
      aria-pressed={kind === "filter" ? active : undefined}
    >
      {icon ? (
        <span className="inline-flex items-center" aria-hidden="true">
          {icon}
        </span>
      ) : null}
      <span className={compact ? "sr-only" : "min-w-0"}>
        {label}
        {compact && count !== undefined ? ` (${count})` : null}
      </span>
      {count !== undefined ? (
        compact ? (
          <span
            className="absolute top-1 right-1 size-2 rounded-full bg-foreground"
            aria-hidden="true"
          />
        ) : (
          <span className="ml-auto text-caption text-muted-foreground">{count}</span>
        )
      ) : null}
    </ButtonPrimitive>
  );
}

export type NavItemLinkProps = Omit<ComponentProps<typeof Link>, "children"> & {
  label: ReactNode;
  icon?: ReactNode;
  count?: number | string;
  /** Spoken in place of the bare count, for example "2 to review". */
  countLabel?: string;
  /** Marks the current page. */
  active?: boolean;
};

/** A NavItem that navigates to another page. Use it for app navigation; NavItem for in-page views. */
export function NavItemLink({
  label,
  icon,
  count,
  countLabel,
  active = false,
  className,
  ...props
}: NavItemLinkProps) {
  return (
    <Link
      {...props}
      data-slot="nav-item"
      className={cn(navItemVariants({ active, compact: false }), "no-underline", className)}
      aria-current={active ? "page" : undefined}
    >
      {icon ? (
        <span className="inline-flex items-center" aria-hidden="true">
          {icon}
        </span>
      ) : null}
      <span className="min-w-0">
        {label}
        {count !== undefined && countLabel ? <span className="sr-only">, {countLabel}</span> : null}
      </span>
      {count !== undefined ? (
        <span
          className="ml-auto text-caption text-muted-foreground tabular-nums"
          aria-hidden={countLabel ? true : undefined}
        >
          {count}
        </span>
      ) : null}
    </Link>
  );
}
