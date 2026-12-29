"use client";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";

export type StepIndicatorProps = {
  steps: readonly string[];
  /** Zero-based index of the current step. */
  current: number;
  className?: string;
};

/** Progress through a short wizard: one bar per step, then "Step n of m · title". */
export function StepIndicator({ steps, current, className }: StepIndicatorProps) {
  return (
    <div className={cn("flex flex-wrap items-center justify-center gap-3", className)}>
      <span className="flex gap-1.5" aria-hidden="true">
        {steps.map((step, index) => (
          <span
            key={step}
            className={cn(
              "h-1 w-7 rounded-full",
              index === current
                ? "bg-foreground"
                : index < current
                  ? "bg-muted-foreground"
                  : "bg-input",
            )}
          />
        ))}
      </span>
      <p className="m-0 text-caption font-medium text-foreground">
        {t("controls.step", {
          current: current + 1,
          total: steps.length,
          title: steps[current] ?? "",
        })}
      </p>
    </div>
  );
}
