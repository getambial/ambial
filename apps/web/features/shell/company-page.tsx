"use client";

import type { ReactNode } from "react";

import { useCompany } from "@/features/shell/shell-context";
import { MobileSidebarButton } from "./mobile-sidebar";

export function CompanyPage({ children }: { children: ReactNode }) {
  const { companyName } = useCompany();
  const header = (
    <div className="mb-4 flex min-w-0 items-center gap-1 lg:hidden print:hidden">
      <MobileSidebarButton />
      <span className="truncate text-body font-medium">{companyName}</span>
    </div>
  );
  return (
    <div
      data-surface="work"
      className="mx-auto w-full max-w-[1250px] px-4 py-4 sm:px-7 sm:py-6 xl:px-10 print:max-w-none print:p-0"
    >
      {header}
      {children}
    </div>
  );
}
