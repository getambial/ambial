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
  expect(boundary.createCompany).toHaveBeenCalledWith(
    "signed-in-user",
    "Synthetic company",
    {
      countryCode: "GB",
      businessType: "limited-company",
    },
    {
      reportingCurrency: "GBP",
      financialYearEnd: { month: 3, day: 31 },
    },
  );

  await expect(createCompanyAction({ error: "" }, form("GB", "sole-trader"))).rejects.toThrow(
    "redirect:/app/companies/new-company",
  );
  expect(boundary.createCompany).toHaveBeenLastCalledWith(
    "signed-in-user",
    "Synthetic company",
    {
      countryCode: "GB",
      businessType: "sole-trader",
    },
    {
      reportingCurrency: "GBP",
      financialYearEnd: { month: 4, day: 5 },
    },
  );

  const custom = form("GB", "limited-company");
  custom.set("reportingCurrency", "EUR");
  custom.set("financialYearEndMonth", "6");
  custom.set("financialYearEndDay", "30");
  await expect(createCompanyAction({ error: "" }, custom)).rejects.toThrow(
    "redirect:/app/companies/new-company",
  );
  expect(boundary.createCompany).toHaveBeenLastCalledWith(
    "signed-in-user",
    "Synthetic company",
    {
      countryCode: "GB",
      businessType: "limited-company",
    },
    {
      reportingCurrency: "EUR",
      financialYearEnd: { month: 6, day: 30 },
    },
  );
  const chf = form("GB", "limited-company");
  chf.set("reportingCurrency", "CHF");
  chf.set("financialYearEndMonth", "12");
  chf.set("financialYearEndDay", "31");
  await expect(createCompanyAction({ error: "" }, chf)).rejects.toThrow(
    "redirect:/app/companies/new-company",
  );
  expect(boundary.createCompany).toHaveBeenLastCalledWith(
    "signed-in-user",
    "Synthetic company",
    {
      countryCode: "GB",
      businessType: "limited-company",
    },
    {
      reportingCurrency: "CHF",
      financialYearEnd: { month: 12, day: 31 },
    },
  );
});

it("rejects non-ECB or invalid reporting currencies and impossible or partial financial year-end dates", async () => {
  const badCurrency = form("GB", "limited-company");
  badCurrency.set("reportingCurrency", "KWD");
  expect(await createCompanyAction({ error: "" }, badCurrency)).toEqual({
    error: "Choose a valid reporting currency and financial year-end date.",
  });

  const badDate = form("GB", "limited-company");
  badDate.set("financialYearEndMonth", "2");
  badDate.set("financialYearEndDay", "30");
  expect(await createCompanyAction({ error: "" }, badDate)).toEqual({
    error: "Choose a valid reporting currency and financial year-end date.",
  });

  const halfFye = form("GB", "limited-company");
  halfFye.set("financialYearEndMonth", "6");
  expect(await createCompanyAction({ error: "" }, halfFye)).toEqual({
    error: "Choose a valid reporting currency and financial year-end date.",
  });

  expect(boundary.createCompany).not.toHaveBeenCalled();
});
