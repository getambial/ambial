"use client";

import { createContext, type ReactNode, useCallback, useContext, useMemo } from "react";

import type { BusinessProfile } from "@/lib/business-profile";
import {
  type CompanyCapabilities,
  type CompanyRole,
  getCompanyCapabilities,
} from "@/lib/company-capabilities";
import type { AppCurrency } from "@/lib/currencies";
import type { FinancialYearEnd } from "@/lib/financial-year";
import type { CompanyParty } from "@/lib/parties";
import type { VatSettings } from "@/lib/vat";

export type ShellCompany = {
  id: string;
  name: string;
  businessProfile?: BusinessProfile | null;
  vatSettings?: VatSettings;
  lockDate?: string | null;
  reportingCurrency?: AppCurrency;
  financialYearEnd?: FinancialYearEnd;
  role?: CompanyRole;
};

type ShellValue = {
  company: ShellCompany;
  companies: { id: string; name: string }[];
  email: string;
  currentUserId?: string;
  parties?: CompanyParty[];
  pendingReviewCount?: number;
  capabilities?: CompanyCapabilities;
};

type ResolvedShellValue = Omit<ShellValue, "capabilities" | "parties" | "currentUserId"> & {
  currentUserId: string;
  parties: CompanyParty[];
  partiesLoaded: boolean;
  capabilities: CompanyCapabilities;
};

const ShellContext = createContext<ResolvedShellValue | null>(null);

/** Account and company details the sidebar needs, on desktop and in the mobile drawer. */
export function ShellProvider({ value, children }: { value: ShellValue; children: ReactNode }) {
  const resolved = useMemo<ResolvedShellValue>(
    () => ({
      ...value,
      currentUserId: value.currentUserId ?? "",
      parties: value.parties ?? [],
      partiesLoaded: value.parties !== undefined,
      capabilities:
        value.capabilities ??
        getCompanyCapabilities({
          company: value.company,
          role: value.company.role,
        }),
    }),
    [value],
  );
  return <ShellContext.Provider value={resolved}>{children}</ShellContext.Provider>;
}

export function useOptionalShell() {
  return useContext(ShellContext);
}

export function useShell() {
  const value = useContext(ShellContext);
  if (!value) throw new Error("useShell must be used inside ShellProvider");
  return value;
}

export function useCapabilities(): CompanyCapabilities {
  return useShell().capabilities;
}

export function useCompany() {
  const { company } = useShell();
  const path = useCallback(
    (subpath = "") => `/app/companies/${encodeURIComponent(company.id)}${subpath}`,
    [company.id],
  );
  return { companyId: company.id, companyName: company.name, path };
}
