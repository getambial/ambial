// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ShellProvider } from "../shell/shell-context";
import type { CompanySettingsInput } from "../../lib/categories";
import { CompanySettings } from "./company-settings";

vi.mock("@/app/app/companies/[companyId]/settings/opening-balance-actions", () => ({
  saveOpeningBalanceAction: vi.fn(),
  deleteOpeningBalanceAction: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  usePathname: () => "/app/companies/studio/settings",
}));

afterEach(cleanup);

it("keeps a bank detail edit pending until Save, and saves category-only edits independently", async () => {
  const company = { id: "studio", name: "Example Studio" };
  const save = vi.fn(async (changes: CompanySettingsInput) => ({ data: changes }));
  render(
    <ShellProvider value={{ company, companies: [company], email: "studio@example.test" }}>
      <CompanySettings
        companyName={company.name}
        businessProfile={null}
        seller={null}
        categories={{ revision: 3, items: [] }}
        save={save}
      />
    </ShellProvider>,
  );

  const bank = screen.getByLabelText("Bank name") as HTMLInputElement;
  fireEvent.change(bank, { target: { value: "Cancelled Bank" } });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(bank.value).toBe("");
  expect(save).not.toHaveBeenCalled();

  fireEvent.change(bank, { target: { value: "Current Bank" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("Saved");
  expect(save.mock.calls[0]?.[0].seller?.bankName).toBe("Current Bank");
  expect(save.mock.calls[0]?.[0].businessProfile).toBeUndefined();

  fireEvent.click(screen.getByRole("button", { name: "Add category" }));
  fireEvent.change(screen.getByLabelText("Category name"), { target: { value: "Supplies" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("Saved");
  expect(save.mock.calls[1]?.[0]).toEqual({
    categories: {
      revision: 3,
      items: [
        {
          id: expect.any(String),
          name: "Supplies",
          group: "other",
          description: "",
          archived: false,
        },
      ],
    },
  });
});

it("confirms an unconfirmed business profile only on Save and keeps billing country separate", async () => {
  const company = { id: "studio", name: "Example Studio" };
  const save = vi.fn(async (changes: CompanySettingsInput) => ({ data: changes }));
  render(
    <ShellProvider value={{ company, companies: [company], email: "studio@example.test" }}>
      <CompanySettings
        companyName={company.name}
        businessProfile={null}
        seller={null}
        categories={{ revision: 1, items: [] }}
        save={save}
      />
    </ShellProvider>,
  );
  const country = screen.getByLabelText("Country of registration") as HTMLSelectElement;
  const businessType = screen.getByLabelText("Business type") as HTMLSelectElement;
  expect(country.value).toBe("");
  expect(businessType.value).toBe("");
  fireEvent.change(country, { target: { value: "GB" } });
  fireEvent.change(businessType, { target: { value: "limited-company" } });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(country.value).toBe("");
  expect(businessType.value).toBe("");
  expect(save).not.toHaveBeenCalled();

  fireEvent.change(country, { target: { value: "GB" } });
  fireEvent.change(businessType, { target: { value: "limited-company" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("Saved");
  expect(save.mock.calls[0]?.[0]).toEqual({
    businessProfile: { countryCode: "GB", businessType: "limited-company" },
  });
  expect(screen.queryByText(/Confirm your country and business type/)).toBeNull();

  fireEvent.change(screen.getByLabelText("Country", { exact: true }), {
    target: { value: "France" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("Saved");
  expect(save.mock.calls[1]?.[0].seller?.country).toBe("France");
  expect(save.mock.calls[1]?.[0].businessProfile).toBeUndefined();
  expect(country.value).toBe("GB");
  expect(businessType.value).toBe("limited-company");
});

it("keeps a failed profile confirmation available for correction", async () => {
  const company = { id: "studio", name: "Example Studio" };
  const save = vi.fn(async (_changes: CompanySettingsInput) => ({ error: "Please try again." }));
  render(
    <ShellProvider value={{ company, companies: [company], email: "studio@example.test" }}>
      <CompanySettings
        companyName={company.name}
        businessProfile={null}
        seller={null}
        categories={{ revision: 1, items: [] }}
        save={save}
      />
    </ShellProvider>,
  );
  fireEvent.change(screen.getByLabelText("Country of registration"), {
    target: { value: "GB" },
  });
  fireEvent.change(screen.getByLabelText("Business type"), {
    target: { value: "limited-company" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("Please try again.");
  expect((screen.getByLabelText("Business type") as HTMLSelectElement).value).toBe(
    "limited-company",
  );
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect((screen.getByLabelText("Country of registration") as HTMLSelectElement).value).toBe("");
});

it("loads the confirmed profile and cancels profile edits with the rest of the form", () => {
  const company = { id: "studio", name: "Example Studio" };
  const save = vi.fn(async (changes: CompanySettingsInput) => ({ data: changes }));
  render(
    <ShellProvider value={{ company, companies: [company], email: "studio@example.test" }}>
      <CompanySettings
        companyName={company.name}
        businessProfile={{ countryCode: "GB", businessType: "limited-company" }}
        seller={null}
        categories={{ revision: 1, items: [] }}
        save={save}
      />
    </ShellProvider>,
  );
  const country = screen.getByLabelText("Country of registration") as HTMLSelectElement;
  const businessType = screen.getByLabelText("Business type") as HTMLSelectElement;
  expect(country.value).toBe("GB");
  expect(businessType.value).toBe("limited-company");
  expect(screen.queryByText(/Confirm your country and business type/)).toBeNull();
  fireEvent.change(country, { target: { value: "" } });
  expect(businessType.value).toBe("");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(country.value).toBe("GB");
  expect(businessType.value).toBe("limited-company");
  expect(save).not.toHaveBeenCalled();
});
