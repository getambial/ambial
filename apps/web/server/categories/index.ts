import "server-only";

import { getDatabase } from "../database";
import type { CompanySettingsInput } from "../../lib/categories";
import { categoryStore } from "./store";

export { CategoryStoreError } from "./store";

export function loadCategories(userId: string, companyId: string) {
  return categoryStore(getDatabase()).loadCategories(userId, companyId);
}
export function saveCompanySettings(
  userId: string,
  companyId: string,
  input: CompanySettingsInput,
) {
  return categoryStore(getDatabase()).saveCompanySettings(userId, companyId, input);
}
