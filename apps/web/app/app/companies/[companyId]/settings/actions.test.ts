import { beforeEach, expect, it, vi } from "vitest";

const boundary = vi.hoisted(() => ({
  getUser: vi.fn(),
  saveCompanySettings: vi.fn(),
  revalidatePath: vi.fn(),
}));
vi.mock("@/server/session", () => ({ getUser: boundary.getUser }));
vi.mock("@/server/categories", () => ({
  saveCompanySettings: boundary.saveCompanySettings,
  CategoryStoreError: class CategoryStoreError extends Error {},
}));
vi.mock("next/cache", () => ({ revalidatePath: boundary.revalidatePath }));

import { saveCompanySettingsAction } from "./actions";

beforeEach(() => {
  vi.resetAllMocks();
  boundary.getUser.mockResolvedValue({ id: "signed-in-user" });
});

it("requires authentication before updating the profile", async () => {
  boundary.getUser.mockResolvedValueOnce(null);
  expect(await saveCompanySettingsAction("company-one", {})).toHaveProperty("error");
  expect(boundary.saveCompanySettings).not.toHaveBeenCalled();
  expect(boundary.revalidatePath).not.toHaveBeenCalled();
});

it("refreshes the company layout after confirmation so capabilities use the saved profile", async () => {
  const changes = {
    businessProfile: { countryCode: "GB", businessType: "limited-company" },
  } as const;
  boundary.saveCompanySettings.mockResolvedValueOnce(changes);
  expect(await saveCompanySettingsAction("company-one", changes)).toEqual({ data: changes });
  expect(boundary.saveCompanySettings).toHaveBeenCalledExactlyOnceWith(
    "signed-in-user",
    "company-one",
    changes,
  );
  expect(boundary.revalidatePath).toHaveBeenCalledWith("/app/companies/company-one", "layout");
});
