"use client";

import type { HTMLAttributes, ReactNode } from "react";

import { cn } from "@/lib/utils";

export type EmptyStateProps = Omit<HTMLAttributes<HTMLDivElement>, "title"> & {
  title: ReactNode;
  description: ReactNode;
  icon?: ReactNode;
  action?: ReactNode;
};

export function EmptyState({
  title,
  description,
  icon,
  action,
  className,
  ...props
}: EmptyStateProps) {
  return (
    <div
      {...props}
      className={cn("grid justify-items-center gap-3 px-6 py-10 text-center", className)}
    >
      {icon ? (
        <div className="text-muted-foreground [&_svg]:size-[18px]" aria-hidden="true">
          {icon}
        </div>
      ) : null}
      <div>
        <h3 className="text-body font-medium text-foreground">{title}</h3>
        <div className="mt-2 max-w-[42ch] text-body text-muted-foreground">{description}</div>
      </div>
      {action ? <div>{action}</div> : null}
    </div>
  );
}
