// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CompanyForm } from "./company-form";

afterEach(cleanup);

it("requires an explicit supported country and business type during setup", async () => {
  const action = vi.fn(async (_state: { error: string }, _data: FormData) => ({ error: "" }));
  render(<CompanyForm action={action} />);
  const name = screen.getByLabelText("Company name");
  const country = screen.getByLabelText("Country of registration") as HTMLSelectElement;
  const businessType = screen.getByLabelText("Business type") as HTMLSelectElement;
  fireEvent.change(name, { target: { value: "Example Ltd" } });
  expect(country.value).toBe("");
  expect(country.required).toBe(true);
  expect(businessType.disabled).toBe(true);
  expect(country.checkValidity()).toBe(false);

  fireEvent.change(country, { target: { value: "GB" } });
  expect(businessType.disabled).toBe(false);
  expect(businessType.checkValidity()).toBe(false);
  fireEvent.change(businessType, { target: { value: "limited-company" } });
  const form = country.form;
  if (!form) throw new Error("Company setup form is missing.");
  expect(form.checkValidity()).toBe(true);
  const data = new FormData(form);
  expect(data.get("countryCode")).toBe("GB");
  expect(data.get("businessType")).toBe("limited-company");
  expect(action).not.toHaveBeenCalled();
  expect(screen.getByText("Ambial currently supports UK limited companies.")).toBeTruthy();
});
