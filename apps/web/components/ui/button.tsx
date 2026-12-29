"use client";

import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { cva } from "class-variance-authority";
import { LoaderCircle } from "lucide-react";
import Link from "next/link";
import type { ButtonHTMLAttributes, ComponentProps, ReactNode } from "react";

import { cn } from "@/lib/utils";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "xs" | "sm" | "md";
export type ButtonShape = "pill" | "rounded";

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  shape?: ButtonShape;
  iconOnly?: boolean;
  loading?: boolean;
  leadingIcon?: ReactNode;
  trailingIcon?: ReactNode;
};

export const buttonVariants = cva(
  "inline-flex min-w-0 shrink-0 cursor-pointer items-center justify-center border font-medium whitespace-nowrap transition-colors outline-none select-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 aria-busy:cursor-progress [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        primary:
          "border-primary bg-primary text-primary-foreground shadow-action hover:bg-primary-hover",
        secondary: "border-input bg-card text-foreground hover:bg-muted",
        ghost:
          "border-transparent bg-transparent text-muted-foreground hover:bg-muted hover:text-foreground",
        danger:
          "border-destructive bg-destructive text-destructive-foreground hover:bg-destructive-hover",
      },
      size: {
        xs: "min-h-7 gap-1.5 px-2.5 py-0.5 text-caption [&_svg]:size-3.5 [@media(pointer:coarse)]:min-h-11",
        sm: "min-h-9 gap-2 px-3 py-1 text-caption [&_svg]:size-4 [@media(pointer:coarse)]:min-h-11",
        md: "min-h-10 gap-2 px-4 py-2 text-body [&_svg]:size-4 [@media(pointer:coarse)]:min-h-11",
      },
      shape: {
        pill: "rounded-full",
        rounded: "rounded-md",
      },
      iconOnly: {
        true: "px-0 py-0",
        false: "",
      },
    },
    compoundVariants: [
      { size: "xs", iconOnly: true, className: "size-7 [@media(pointer:coarse)]:size-11" },
      { size: "sm", iconOnly: true, className: "size-8 [@media(pointer:coarse)]:size-11" },
      { size: "md", iconOnly: true, className: "size-10 [@media(pointer:coarse)]:size-11" },
    ],
    defaultVariants: {
      variant: "secondary",
      size: "md",
      shape: "pill",
      iconOnly: false,
    },
  },
);

export function Button({
  variant = "secondary",
  size = "md",
  shape = "pill",
  iconOnly,
  loading = false,
  leadingIcon,
  trailingIcon,
  className,
  children,
  disabled,
  type = "button",
  "aria-busy": ariaBusy,
  ...props
}: ButtonProps) {
  const hasChildren = children !== undefined && children !== null && children !== false;
  const isIconOnly = iconOnly ?? !hasChildren;

  return (
    <ButtonPrimitive
      {...props}
      type={type}
      data-slot="button"
      className={cn(buttonVariants({ variant, size, shape, iconOnly: isIconOnly }), className)}
      disabled={disabled || loading}
      aria-busy={loading ? true : ariaBusy}
    >
      {loading ? (
        <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
      ) : leadingIcon ? (
        <span className="inline-flex items-center" aria-hidden="true">
          {leadingIcon}
        </span>
      ) : null}
      {hasChildren ? (
        <span className="inline-flex min-w-0 items-center justify-center gap-1.5">{children}</span>
      ) : null}
      {!loading && trailingIcon ? (
        <span className="inline-flex items-center" aria-hidden="true">
          {trailingIcon}
        </span>
      ) : null}
    </ButtonPrimitive>
  );
}

export type ButtonLinkProps = ComponentProps<typeof Link> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  shape?: ButtonShape;
  iconOnly?: boolean;
  leadingIcon?: ReactNode;
  trailingIcon?: ReactNode;
};

/** A navigation link with button styling, for actions that open another page. */
export function ButtonLink({
  variant = "secondary",
  size = "md",
  shape = "pill",
  iconOnly,
  leadingIcon,
  trailingIcon,
  className,
  children,
  ...props
}: ButtonLinkProps) {
  const hasChildren = children !== undefined && children !== null && children !== false;
  const isIconOnly = iconOnly ?? !hasChildren;

  return (
    <Link
      {...props}
      data-slot="button"
      className={cn(
        buttonVariants({ variant, size, shape, iconOnly: isIconOnly }),
        "no-underline",
        className,
      )}
    >
      {leadingIcon ? (
        <span className="inline-flex items-center" aria-hidden="true">
          {leadingIcon}
        </span>
      ) : null}
      {hasChildren ? (
        <span className="inline-flex min-w-0 items-center justify-center gap-1.5">{children}</span>
      ) : null}
      {trailingIcon ? (
        <span className="inline-flex items-center" aria-hidden="true">
          {trailingIcon}
        </span>
      ) : null}
    </Link>
  );
}
