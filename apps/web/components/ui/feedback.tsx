"use client";

import { cva } from "class-variance-authority";
import type { HTMLAttributes, ReactNode } from "react";

import { cn } from "@/lib/utils";

export type FeedbackTone = "info" | "success" | "warning" | "danger";

export type FeedbackProps = Omit<HTMLAttributes<HTMLDivElement>, "title"> & {
  tone?: FeedbackTone;
  title: ReactNode;
};

const feedbackVariants = cva(
  "flex flex-col items-start gap-1 rounded-md border border-border p-4 text-body",
  {
    variants: {
      tone: {
        info: "bg-muted text-muted-foreground",
        success: "bg-success-soft text-success",
        warning: "bg-warning-soft text-warning",
        danger: "bg-danger-soft text-destructive",
      },
    },
    defaultVariants: { tone: "info" },
  },
);

export function Feedback({
  tone = "info",
  title,
  className,
  children,
  role,
  ...props
}: FeedbackProps) {
  return (
    <div
      {...props}
      className={cn(feedbackVariants({ tone }), className)}
      role={role ?? (tone === "danger" ? "alert" : "status")}
    >
      <div className="mb-1 font-medium">{title}</div>
      {children ? <div>{children}</div> : null}
    </div>
  );
}
