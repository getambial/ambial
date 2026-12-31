// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ShellProvider } from "../shell/shell-context";
import type { CompanySettingsInput } from "../../lib/categories";
import { CompanySettings } from "./company-settings";

vi.mock("@/app/app/companies/[companyId]/settings/opening-balance-actions", () => ({
  saveOpeningBalanceAction: vi.fn(),
  deleteOpeningBalanceAction: vi.fn(),
}));
vi.mock("@/app/app/companies/[companyId]/settings/period-lock-actions", () => ({
  loadPeriodLockReadinessAction: vi.fn(),
  updatePeriodLockAction: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  usePathname: () => "/app/companies/studio/settings",
}));

afterEach(cleanup);

it("rolls back edits on Cancel and submits only the dirty settings slice on Save", async () => {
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
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  expect(save.mock.calls[0]?.[0].seller?.bankName).toBe("Current Bank");
  expect(save.mock.calls[0]?.[0].businessProfile).toBeUndefined();

  fireEvent.click(screen.getByRole("button", { name: "Add category" }));
  fireEvent.change(screen.getByLabelText("Category name"), { target: { value: "Supplies" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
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

it("keeps billing country independent from confirmed registration profile and retains draft on failed save", async () => {
  const company = { id: "studio", name: "Example Studio" };
  const save = vi
    .fn<
      (changes: CompanySettingsInput) => Promise<{ data: CompanySettingsInput } | { error: string }>
    >()
    .mockResolvedValueOnce({ error: "save-failed" })
    .mockImplementation(async (changes) => ({ data: changes }));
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
  fireEvent.change(country, { target: { value: "GB" } });
  fireEvent.change(businessType, { target: { value: "limited-company" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByRole("alert");
  expect(businessType.value).toBe("limited-company");

  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(save.mock.calls[1]?.[0]).toEqual({
    businessProfile: { countryCode: "GB", businessType: "limited-company" },
  });

  fireEvent.change(screen.getByLabelText("Country", { exact: true }), {
    target: { value: "France" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(3));
  expect(save.mock.calls[2]?.[0].seller?.country).toBe("France");
  expect(save.mock.calls[2]?.[0].businessProfile).toBeUndefined();
  expect(country.value).toBe("GB");
  expect(businessType.value).toBe("limited-company");
});

it("blocks invalid UK VAT check digits client-side and normalises valid GB fields before Save", async () => {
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

  fireEvent.change(vatInput, { target: { value: "GB123456789" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByRole("alert");
  expect(save).not.toHaveBeenCalled();

  fireEvent.change(crnInput, { target: { value: "sc 123456" } });
  fireEvent.change(vatInput, { target: { value: "364 6989 38" } });
  fireEvent.change(sortCodeInput, { target: { value: "040075" } });
  fireEvent.change(accountNumberInput, { target: { value: "1234 5678" } });
  fireEvent.change(postcodeInput, { target: { value: "sw1a1aa" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));

  expect(save.mock.calls[0]?.[0].seller).toMatchObject({
    companyNumber: "SC123456",
    vatNumber: "GB364698938",
    sortCode: "04-00-75",
    accountNumber: "12345678",
    postalCode: "SW1A 1AA",
  });
});

it("resets an unsaved reporting currency edit when books become locked and still saves financial year end cleanly", async () => {
  const company = { id: "studio", name: "Example Studio" };
  const save = vi.fn(async (changes: CompanySettingsInput) => ({ data: changes }));
  const baseProps = {
    companyName: company.name,
    businessProfile: { countryCode: "GB", businessType: "limited-company" } as const,
    reportingCurrency: "GBP" as const,
    financialYearEnd: { month: 12, day: 31 },
    today: "2026-08-14",
    seller: null,
    categories: { revision: 1, items: [] },
    save,
  };

  const { rerender } = render(
    <ShellProvider value={{ company, companies: [company], email: "studio@example.test" }}>
      <CompanySettings {...baseProps} periodLock={{ lockDate: null, history: [] }} />
    </ShellProvider>,
  );

  const currencySelect = screen.getByLabelText("Reporting currency") as HTMLSelectElement;
  fireEvent.change(currencySelect, { target: { value: "EUR" } });
  expect(currencySelect.value).toBe("EUR");

  // Books are locked on the same page before Save: currency must revert to GBP and disable
  rerender(
    <ShellProvider value={{ company, companies: [company], email: "studio@example.test" }}>
      <CompanySettings {...baseProps} periodLock={{ lockDate: "2026-03-31", history: [] }} />
    </ShellProvider>,
  );
  expect(currencySelect.disabled).toBe(true);
  expect(currencySelect.value).toBe("GBP");

  // Changing financial year end and saving must NOT submit reportingCurrency
  fireEvent.click(screen.getByRole("button", { name: "31 Mar" }));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  expect(save.mock.calls[0]?.[0]).toEqual({
    financialYearEnd: { month: 3, day: 31 },
  });
});

it("saves VAT registration with an effective date without throwing on async state updates", async () => {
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

  fireEvent.click(screen.getByLabelText(/Registered for VAT/i));
  fireEvent.change(screen.getByLabelText(/VAT registration date/i), {
    target: { value: "2026-01-01" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  expect(save.mock.calls[0]?.[0]).toEqual({
    vatSettings: { registered: true, effectiveFrom: "2026-01-01" },
  });
});
