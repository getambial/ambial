"use client";

import type { HTMLAttributes } from "react";

import { cn } from "@/lib/utils";

export type StageProps = HTMLAttributes<HTMLElement> & {
  as?: "div" | "main" | "section";
};

/** The rounded brand-gradient surface that focused flows and the app's work area sit on. */
export function Stage({ as: Element = "div", className, children, ...props }: StageProps) {
  return (
    <Element
      {...props}
      data-slot="stage"
      className={cn(
        "relative isolate overflow-hidden rounded-floating bg-shell bg-[image:var(--ctx-gradient-stage)] shadow-[0_0_0_1px_var(--ctx-color-border)]",
        className,
      )}
    >
      {children}
    </Element>
  );
}
