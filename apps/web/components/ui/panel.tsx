"use client";

import { cva } from "class-variance-authority";
import type { HTMLAttributes } from "react";

import { cn } from "@/lib/utils";

export type PanelVariant = "default" | "floating";

export type PanelProps = HTMLAttributes<HTMLDivElement> & {
  /** `floating` lifts the panel off a Stage with the brand halo instead of a border. */
  variant?: PanelVariant;
};

const panelVariants = cva("bg-card p-6 text-foreground", {
  variants: {
    variant: {
      default: "rounded-lg border border-border shadow-surface",
      floating: "rounded-floating shadow-floating",
    },
  },
  defaultVariants: { variant: "default" },
});

export function Panel({ variant = "default", className, children, ...props }: PanelProps) {
  return (
    <div {...props} className={cn(panelVariants({ variant }), className)}>
      {children}
    </div>
  );
}
