import { ChevronDown } from "lucide-react";
import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";
import { fieldControlVariants } from "./field-control";

export type NativeSelectProps = ComponentProps<"select">;

/**
 * A native select with a consistent chevron. The browser's own arrow sits at a different
 * inset in each engine, so it is hidden and drawn here instead.
 */
export function NativeSelect({ className, children, ...props }: NativeSelectProps) {
  return (
    <span data-slot="native-select-wrapper" className="relative inline-grid min-w-0">
      <select
        {...props}
        data-slot="native-select"
        className={cn(fieldControlVariants(), "cursor-pointer appearance-none pr-9", className)}
      >
        {children}
      </select>
      <ChevronDown
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 text-muted-foreground"
      />
    </span>
  );
}
