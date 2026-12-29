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

it("uses GB country-pack placeholders, blocks invalid UK VAT numbers, and normalises valid UK fields", async () => {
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

  const crnInput = screen.getByLabelText("Company registration number") as HTMLInputElement;
  const vatInput = screen.getByLabelText("VAT number") as HTMLInputElement;
  const sortCodeInput = screen.getByLabelText("Sort code") as HTMLInputElement;
  const accountNumberInput = screen.getByLabelText("Account number") as HTMLInputElement;
  const postcodeInput = screen.getByLabelText("Postcode") as HTMLInputElement;

  expect(crnInput.placeholder).toBe("01234567");
  expect(vatInput.placeholder).toBe("GB123456782");
  expect(sortCodeInput.placeholder).toBe("04-00-75");
  expect(accountNumberInput.placeholder).toBe("12345678");
  expect(postcodeInput.placeholder).toBe("SW1A 1AA");

  fireEvent.change(vatInput, { target: { value: "GB123456789" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText(/failed the HMRC check-digit check/i);
  expect(save).not.toHaveBeenCalled();

  fireEvent.change(crnInput, { target: { value: "sc 123456" } });
  fireEvent.change(vatInput, { target: { value: "364 6989 38" } });
  fireEvent.change(sortCodeInput, { target: { value: "040075" } });
  fireEvent.change(accountNumberInput, { target: { value: "1234 5678" } });
  fireEvent.change(postcodeInput, { target: { value: "sw1a1aa" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("Saved");

  expect(save).toHaveBeenCalledTimes(1);
  expect(save.mock.calls[0]?.[0].seller).toMatchObject({
    companyNumber: "SC123456",
    vatNumber: "GB364698938",
    sortCode: "04-00-75",
    accountNumber: "12345678",
    postalCode: "SW1A 1AA",
  });
});

it("saves VAT registration status and optional effective date for a GB company", async () => {
  const company = { id: "studio", name: "Example Studio" };
  const save = vi.fn(async (changes: CompanySettingsInput) => ({ data: changes }));
  render(
    <ShellProvider value={{ company, companies: [company], email: "studio@example.test" }}>
      <CompanySettings
        companyName={company.name}
        businessProfile={{ countryCode: "GB", businessType: "limited-company" }}
        vatSettings={{ registered: false, effectiveFrom: null }}
        seller={null}
        categories={{ revision: 1, items: [] }}
        save={save}
      />
    </ShellProvider>,
  );

  const toggle = screen.getByLabelText(/Registered for VAT/i) as HTMLInputElement;
  expect(toggle.checked).toBe(false);
  fireEvent.click(toggle);
  const dateInput = screen.getByLabelText(/VAT registration date/i) as HTMLInputElement;
  fireEvent.change(dateInput, { target: { value: "2026-04-01" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("Saved");

  expect(save).toHaveBeenCalledWith({
    vatSettings: { registered: true, effectiveFrom: "2026-04-01" },
  });

  fireEvent.click(toggle);
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("Saved");
  expect(save).toHaveBeenLastCalledWith({
    vatSettings: { registered: false, effectiveFrom: null },
  });
});
