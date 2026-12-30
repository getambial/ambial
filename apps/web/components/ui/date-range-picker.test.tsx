// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DateRangePicker } from "./date-range-picker";

afterEach(cleanup);

const value = { from: "2026-04-01", to: "2026-06-30" };
const today = "2026-08-14";

function setup() {
  const onChange = vi.fn();
  render(<DateRangePicker value={value} today={today} onChange={onChange} />);
  const trigger = screen.getByRole("button", {
    name: "Select date range: 1 Apr 2026 – 30 Jun 2026",
  });
  fireEvent.click(trigger);
  return { onChange, trigger };
}

it("shows the exact active dates and applies a preset immediately", async () => {
  const { onChange, trigger } = setup();
  expect(trigger.textContent).toContain("1 Apr 2026 – 30 Jun 2026");
  fireEvent.click(screen.getByRole("button", { name: "This month" }));
  expect(onChange).toHaveBeenCalledExactlyOnceWith({ from: "2026-08-01", to: today });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("navigates calendar years and prevents future quarter selection", () => {
  const { onChange } = setup();
  expect(screen.getByRole("button", { name: "Next year" }).hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("button", { name: "Q4 Oct to Dec" }).hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("button", { name: "Q2 Apr to Jun" }).getAttribute("aria-pressed")).toBe(
    "true",
  );
  fireEvent.click(screen.getByRole("button", { name: "Previous year" }));
  expect(screen.getByText("2025")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Q1 Jan to Mar" }));
  expect(onChange).toHaveBeenCalledExactlyOnceWith({ from: "2025-01-01", to: "2025-03-31" });
});

it("keeps custom dates in the popup until a valid range is applied", () => {
  const { onChange } = setup();
  expect(screen.queryByLabelText("From")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Custom range" }));
  fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-07-12" } });
  expect(screen.getByRole("button", { name: "Apply" }).hasAttribute("disabled")).toBe(true);
  fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-08-15" } });
  expect(screen.getByRole("button", { name: "Apply" }).hasAttribute("disabled")).toBe(true);
  fireEvent.change(screen.getByLabelText("To"), { target: { value: today } });
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Apply" }));
  expect(onChange).toHaveBeenCalledExactlyOnceWith({ from: "2026-07-12", to: today });
});

it("discards unapplied edits when reopened and restores trigger focus on Escape", async () => {
  const { trigger, onChange } = setup();
  fireEvent.click(screen.getByRole("button", { name: "Custom range" }));
  fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-07-12" } });
  fireEvent.keyDown(screen.getByLabelText("From"), { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("button", { name: "Custom range" }));
  expect(screen.getByLabelText<HTMLInputElement>("From").value).toBe(value.from);
  expect(screen.getByLabelText<HTMLInputElement>("To").value).toBe(value.to);
});

it("aligns presets, financial-year stepping and quarters to a custom financial year end", () => {
  const onChange = vi.fn();
  render(
    <DateRangePicker
      value={{ from: "2026-04-01", to: "2026-06-30" }}
      today={today}
      financialYearEnd={{ month: 3, day: 31 }}
      onChange={onChange}
    />,
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Select date range: 1 Apr 2026 – 30 Jun 2026" }),
  );
  expect(screen.getByText("FY 2026/27")).toBeTruthy();
  expect(screen.getByRole("button", { name: "This financial year" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Last financial year" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Q1 Apr to Jun" }).getAttribute("aria-pressed")).toBe(
    "true",
  );
  expect(screen.getByRole("button", { name: "Q3 Oct to Dec" }).hasAttribute("disabled")).toBe(true);

  fireEvent.click(screen.getByRole("button", { name: "Previous year" }));
  expect(screen.getByText("FY 2025/26")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Q1 Apr to Jun" }));
  expect(onChange).toHaveBeenCalledExactlyOnceWith({ from: "2025-04-01", to: "2025-06-30" });
});
