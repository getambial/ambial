import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";
import { fieldControlVariants } from "./field-control";

export type TextareaProps = ComponentProps<"textarea">;

export function Textarea({ className, ...props }: TextareaProps) {
  return (
    <textarea
      {...props}
      data-slot="textarea"
      className={cn(fieldControlVariants(), "min-h-24 resize-y", className)}
    />
  );
}
