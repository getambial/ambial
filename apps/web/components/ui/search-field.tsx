"use client";

import { Search } from "lucide-react";
import { useId } from "react";

import { cn } from "@/lib/utils";
import { Input, type InputProps } from "./input";

export type SearchFieldProps = Omit<InputProps, "type"> & {
  /** Accessible name; the field shows its placeholder rather than a visible label. */
  label: string;
};

export function SearchField({ label, className, placeholder, id, ...props }: SearchFieldProps) {
  const generatedId = useId();
  const inputId = id ?? generatedId;
  return (
    <label htmlFor={inputId} className={cn("relative flex min-w-0 items-center", className)}>
      <span className="sr-only">{label}</span>
      <Search
        className="pointer-events-none absolute left-3 size-4 text-muted-foreground"
        aria-hidden="true"
      />
      <Input
        {...props}
        id={inputId}
        type="search"
        placeholder={placeholder ?? label}
        className="pl-9"
      />
    </label>
  );
}
