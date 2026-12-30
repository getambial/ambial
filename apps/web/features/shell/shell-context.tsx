"use client";

import { createContext, type ReactNode, useCallback, useContext } from "react";

import type { BusinessProfile } from "@/lib/business-profile";
import type { AppCurrency } from "@/lib/currencies";
import type { FinancialYearEnd } from "@/lib/financial-year";
import type { VatSettings } from "@/lib/vat";

export type ShellCompany = {
  id: string;
  name: string;
  businessProfile?: BusinessProfile | null;
  vatSettings?: VatSettings;
  lockDate?: string | null;
  reportingCurrency?: AppCurrency;
  financialYearEnd?: FinancialYearEnd;
};

type ShellValue = {
  company: ShellCompany;
  companies: { id: string; name: string }[];
  email: string;
  pendingReviewCount?: number;
};

const ShellContext = createContext<ShellValue | null>(null);

/** Account and company details the sidebar needs, on desktop and in the mobile drawer. */
export function ShellProvider({ value, children }: { value: ShellValue; children: ReactNode }) {
  return <ShellContext.Provider value={value}>{children}</ShellContext.Provider>;
}

export function useOptionalShell() {
  return useContext(ShellContext);
}

export function useShell() {
  const value = useContext(ShellContext);
  if (!value) throw new Error("useShell must be used inside ShellProvider");
  return value;
}

export function useCompany() {
  const { company } = useShell();
  const path = useCallback(
    (subpath = "") => `/app/companies/${encodeURIComponent(company.id)}${subpath}`,
    [company.id],
  );
  return { companyId: company.id, companyName: company.name, path };
}
