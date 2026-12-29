import { beforeEach, expect, it, vi } from "vitest";

const boundary = vi.hoisted(() => ({
  getUser: vi.fn(),
  createCompany: vi.fn(),
  redirect: vi.fn(),
}));
vi.mock("@/server/session", () => ({ getUser: boundary.getUser }));
vi.mock("@/server/companies", () => ({ createCompany: boundary.createCompany }));
vi.mock("next/navigation", () => ({ redirect: boundary.redirect }));

import { createCompanyAction } from "./actions";

function form(countryCode?: string, businessType?: string) {
  const data = new FormData();
  data.set("name", "  Synthetic company  ");
  if (countryCode !== undefined) data.set("countryCode", countryCode);
  if (businessType !== undefined) data.set("businessType", businessType);
  return data;
}

beforeEach(() => {
  vi.resetAllMocks();
  boundary.getUser.mockResolvedValue({ id: "signed-in-user" });
  boundary.createCompany.mockResolvedValue({ id: "new-company" });
  boundary.redirect.mockImplementation((path: string) => {
    throw new Error(`redirect:${path}`);
  });
});

it("requires authentication before accepting a company profile", async () => {
  boundary.getUser.mockResolvedValueOnce(null);
  await expect(createCompanyAction({ error: "" }, form("GB", "limited-company"))).rejects.toThrow(
    "redirect:/app/login",
  );
  expect(boundary.createCompany).not.toHaveBeenCalled();
});

it("requires an explicit supported country and business type", async () => {
  for (const data of [
    form(),
    form("GB"),
    form("US", "limited-company"),
    form("GB", "partnership"),
  ]) {
    expect(await createCompanyAction({ error: "" }, data)).toEqual({
      error: "Choose a supported country and business type.",
    });
  }
  expect(boundary.createCompany).not.toHaveBeenCalled();
});

it("creates the selected company profile under the signed-in person", async () => {
  await expect(createCompanyAction({ error: "" }, form("GB", "limited-company"))).rejects.toThrow(
    "redirect:/app/companies/new-company",
  );
  expect(boundary.createCompany).toHaveBeenCalledWith("signed-in-user", "Synthetic company", {
    countryCode: "GB",
    businessType: "limited-company",
  });

  await expect(createCompanyAction({ error: "" }, form("GB", "sole-trader"))).rejects.toThrow(
    "redirect:/app/companies/new-company",
  );
  expect(boundary.createCompany).toHaveBeenLastCalledWith("signed-in-user", "Synthetic company", {
    countryCode: "GB",
    businessType: "sole-trader",
  });
});
