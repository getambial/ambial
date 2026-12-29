"use client";

import { Input as InputPrimitive } from "@base-ui/react/input";
import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";
import { fieldControlVariants } from "./field-control";

export type InputProps = ComponentProps<"input">;

export function Input({ className, type, ...props }: InputProps) {
  return (
    <InputPrimitive
      {...props}
      type={type}
      data-slot="input"
      className={cn(
        fieldControlVariants(),
        "file:inline-flex file:border-0 file:bg-transparent file:text-foreground",
        className,
      )}
    />
  );
}
