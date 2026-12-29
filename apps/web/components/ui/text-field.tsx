"use client";

import type { InputHTMLAttributes, ReactNode } from "react";

import { Input } from "./input";

export type TextFieldProps = Omit<InputHTMLAttributes<HTMLInputElement>, "id"> & {
  id: string;
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
};

export function TextField({
  id,
  label,
  hint,
  error,
  className,
  "aria-describedby": describedBy,
  "aria-invalid": ariaInvalid,
  ...props
}: TextFieldProps) {
  const hasHint = hint !== undefined && hint !== null && hint !== false;
  const hasError = error !== undefined && error !== null && error !== false;
  const hintId = hasHint ? `${id}-hint` : undefined;
  const errorId = hasError ? `${id}-error` : undefined;
  const descriptionIds = [describedBy, hintId, errorId].filter(Boolean).join(" ") || undefined;

  return (
    <div className="grid min-w-0 gap-2">
      <label className="text-body font-medium text-foreground" htmlFor={id}>
        {label}
      </label>
      <Input
        {...props}
        id={id}
        className={className}
        aria-describedby={descriptionIds}
        aria-invalid={hasError ? true : ariaInvalid}
      />
      {hasHint ? (
        <div className="text-caption text-muted-foreground" id={hintId}>
          {hint}
        </div>
      ) : null}
      {hasError ? (
        <div className="text-caption text-destructive" id={errorId} role="alert">
          {error}
        </div>
      ) : null}
    </div>
  );
}
