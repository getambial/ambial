"use client";

import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { LoaderCircle } from "lucide-react";
import Link from "next/link";
import type { ButtonHTMLAttributes, ComponentProps, ReactNode } from "react";

import { cn } from "@/lib/utils";
import {
  type ButtonShape,
  type ButtonSize,
  type ButtonVariant,
  buttonVariants,
} from "./button-variants";

export { buttonVariants, type ButtonShape, type ButtonSize, type ButtonVariant };

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  shape?: ButtonShape;
  iconOnly?: boolean;
  loading?: boolean;
  leadingIcon?: ReactNode;
  trailingIcon?: ReactNode;
};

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
