"use client";

import type { ButtonHTMLAttributes } from "react";

import { Button, type ButtonShape, type ButtonSize, type ButtonVariant } from "./button";

export type IconButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  label: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  shape?: ButtonShape;
  loading?: boolean;
};

/** Icon-only Button with a required accessible label. */
export function IconButton({
  label,
  variant = "ghost",
  size = "sm",
  shape = "rounded",
  loading = false,
  children,
  ...props
}: IconButtonProps) {
  return (
    <Button
      {...props}
      data-slot="icon-button"
      variant={variant}
      size={size}
      shape={shape}
      iconOnly
      loading={loading}
      aria-label={label}
      leadingIcon={children}
    />
  );
}
