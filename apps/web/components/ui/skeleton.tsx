"use client";

import type { HTMLAttributes } from "react";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";

export type SkeletonProps = Omit<HTMLAttributes<HTMLDivElement>, "children"> & {
  label?: string;
};

export function Skeleton({ className, label = t("controls.loading"), ...props }: SkeletonProps) {
  return (
    <div
      {...props}
      className={cn(
        "block h-4 animate-pulse rounded-sm bg-selection motion-reduce:animate-none",
        className,
      )}
      role="status"
      aria-busy="true"
      aria-label={label}
    />
  );
}
