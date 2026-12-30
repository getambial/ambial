import "server-only";

import { type CreateCompanyOptions, companyStore } from "./company-store";
import { getDatabase } from "./database";
import type { BusinessProfile } from "../lib/business-profile";

export type { Company, CreateCompanyOptions } from "./company-store";

export function listCompanies(userId: string) {
  return companyStore(getDatabase()).listCompanies(userId);
}

export function getCompany(userId: string, companyId: string) {
  return companyStore(getDatabase()).getCompany(userId, companyId);
}

export function createCompany(
  userId: string,
  name: string,
  businessProfile?: BusinessProfile,
  options?: CreateCompanyOptions,
) {
  return companyStore(getDatabase()).createCompany(userId, name, businessProfile, options);
}
