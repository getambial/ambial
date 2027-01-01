// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { CsvColumnMapping, PreviewStatementRow } from "../../lib/statement-import";
import { ShellProvider } from "../shell/shell-context";
import { StatementImport } from "./statement-import";

afterEach(cleanup);

it("clears approval on file replacement and only confirms the reviewed file and hash", async () => {
  const company = { id: "studio", name: "Example Studio" };
  const preview = vi.fn(async (form: FormData) => {
    const file = form.get("file") as File;
    if (file.name === "invalid.csv") return { error: "Row 3 has an inconsistent wallet balance." };
    const amount = { currency: "GBP", minorUnits: "1200" } as const;
    const row: PreviewStatementRow = {
      account: "Main",
      rowNumber: 2,
      transactionId: file.name,
      type: "TOPUP",
      completedDate: "2026-07-14",
      description: "Customer payment",
      reference: "",
      amount,
      paymentAmount: amount,
      originalAmount: amount,
      balance: amount,
      fee: { currency: "GBP", minorUnits: "0" },
      exchangeRate: null,
      status: "new",
    };
    return { data: { fileHash: `${file.name}-hash`, rows: [row], newCount: 1, duplicateCount: 0 } };
  });
  const confirm = vi.fn(async (_form: FormData, _hash: string) => ({
    data: { importedCount: 1, duplicateCount: 0 },
  }));
  render(
    <ShellProvider value={{ company, companies: [company], email: "studio@example.test" }}>
      <StatementImport
        companyId={company.id}
        companyName={company.name}
        actions={{ preview, confirm }}
      />
    </ShellProvider>,
  );
  function choose(name: string) {
    fireEvent.change(screen.getByLabelText("Statement file"), {
      target: { files: [new File(["statement"], name)] },
    });
  }
  choose("first.csv");
  fireEvent.click(await screen.findByRole("checkbox"));
  choose("invalid.csv");
  await screen.findByText("Row 3 has an inconsistent wallet balance.");
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(confirm).not.toHaveBeenCalled();

  choose("second.csv");
  const checkbox = await screen.findByRole("checkbox");
  const button = screen.getByRole("button", { name: "Import 1 transaction" }) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  fireEvent.click(checkbox);
  fireEvent.click(button);
  await screen.findByText("Import complete");
  expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.any(FormData), "second.csv-hash");
  const submitted = confirm.mock.lastCall?.[0];
  expect(submitted?.get("file")).toMatchObject({ name: "second.csv" });
});

it("opens the column mapper for a non-Revolut bank CSV and confirms via confirmCsv", async () => {
  const company = { id: "studio", name: "Example Studio" };
  const inspect = vi.fn(async () => ({
    data: {
      isRevolut: false,
      detectedDelimiter: "," as const,
      headers: ["Date", "Counter Party", "Reference", "Amount (GBP)", "Balance (GBP)"],
      sampleRows: [["14/04/2026", "Acme Client", "INV-1", "100.00", "200.00"]],
      suggested: {
        currency: "GBP" as const,
        dateColumn: "Date",
        dateFormat: "auto" as const,
        descriptionColumn: "Counter Party",
        referenceColumn: "Reference",
        amountMode: "signed" as const,
        amountColumn: "Amount (GBP)",
        balanceColumn: "Balance (GBP)",
      },
    },
  }));
  const preview = vi.fn();
  const confirm = vi.fn();
  const previewCsv = vi.fn(async (_form: FormData, mapping: CsvColumnMapping) => {
    const amount = { currency: "GBP", minorUnits: "10000" } as const;
    return {
      data: {
        fileHash: "starling-hash",
        newCount: 1,
        duplicateCount: 0,
        rows: [
          {
            account: mapping.accountName,
            rowNumber: 2,
            transactionId: "csv_1",
            type: "CREDIT",
            completedDate: "2026-04-14",
            description: "Acme Client",
            reference: "INV-1",
            amount,
            paymentAmount: amount,
            originalAmount: amount,
            balance: { currency: "GBP" as const, minorUnits: "20000" },
            fee: { currency: "GBP" as const, minorUnits: "0" },
            exchangeRate: null,
            status: "new" as const,
          },
        ],
      },
    };
  });
  const confirmCsv = vi.fn(async () => ({ data: { importedCount: 1, duplicateCount: 0 } }));

  render(
    <ShellProvider value={{ company, companies: [company], email: "studio@example.test" }}>
      <StatementImport
        companyId={company.id}
        companyName={company.name}
        actions={{ inspect, preview, confirm, previewCsv, confirmCsv }}
      />
    </ShellProvider>,
  );

  fireEvent.change(screen.getByLabelText("Statement file"), {
    target: { files: [new File(["Date,Counter Party\n"], "starling-business.csv")] },
  });

  await screen.findByText("Map CSV columns");
  expect(preview).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Preview statement" }));
  const checkbox = await screen.findByRole("checkbox");
  fireEvent.click(checkbox);
  fireEvent.click(screen.getByRole("button", { name: "Import 1 transaction" }));
  await screen.findByText("Import complete");

  expect(confirmCsv).toHaveBeenCalledExactlyOnceWith(
    expect.any(FormData),
    expect.objectContaining({
      accountName: "Starling business",
      currency: "GBP",
      dateColumn: "Date",
      descriptionColumn: "Counter Party",
      amountColumn: "Amount (GBP)",
      balanceColumn: "Balance (GBP)",
    }),
    "starling-hash",
  );
  expect(confirm).not.toHaveBeenCalled();
});

it("keeps the last successfully inspected delimiter when reinspecting with a different delimiter fails", async () => {
  const company = { id: "studio", name: "Example Studio" };
  const inspect = vi.fn(async (form: FormData) => {
    if (form.get("delimiter") === ";") {
      return { error: "This CSV file needs a header row with at least two columns." };
    }
    return {
      data: {
        isRevolut: false,
        detectedDelimiter: "," as const,
        headers: ["Date", "Description", "Amount (GBP)"],
        sampleRows: [["2026-04-01", "Coffee", "-3.50"]],
        suggested: {
          currency: "GBP" as const,
          delimiter: "auto" as const,
          dateColumn: "Date",
          dateFormat: "iso" as const,
          descriptionColumn: "Description",
          amountMode: "signed" as const,
          amountColumn: "Amount (GBP)",
        },
      },
    };
  });

  render(
    <ShellProvider value={{ company, companies: [company], email: "studio@example.test" }}>
      <StatementImport
        companyId={company.id}
        companyName={company.name}
        actions={{
          inspect,
          preview: vi.fn(),
          confirm: vi.fn(),
          previewCsv: vi.fn(),
          confirmCsv: vi.fn(),
        }}
      />
    </ShellProvider>,
  );

  fireEvent.change(screen.getByLabelText("Statement file"), {
    target: {
      files: [new File(["Date,Description,Amount (GBP)\n2026-04-01,Coffee,-3.50"], "bank.csv")],
    },
  });
  await screen.findByText("Map CSV columns");

  const delimiterSelect = screen.getByLabelText("Column delimiter") as HTMLSelectElement;
  expect(delimiterSelect.value).toBe("auto");

  fireEvent.change(delimiterSelect, { target: { value: ";" } });
  await screen.findByText("This CSV file needs a header row with at least two columns.");
  expect(delimiterSelect.value).toBe("auto");
});

it("disables column mapper edits during delimiter reinspection and preserves the latest wallet name", async () => {
  const company = { id: "studio", name: "Example Studio" };
  type InspectData = {
    data: {
      isRevolut: false;
      detectedDelimiter: ";";
      headers: string[];
      sampleRows: string[][];
      suggested: Partial<CsvColumnMapping>;
    };
  };
  const deferred = { resolve: null as ((value: InspectData) => void) | null };
  const inspect = vi.fn(async (form: FormData) => {
    const requestedDelimiter = form.get("delimiter");
    if (requestedDelimiter === ";" || requestedDelimiter === "\t") {
      return await new Promise<InspectData>((resolve) => {
        deferred.resolve = resolve;
      });
    }
    return {
      data: {
        isRevolut: false,
        detectedDelimiter: "," as const,
        headers: ["Date", "Description", "Amount (GBP)"],
        sampleRows: [["2026-04-01", "Coffee", "-3.50"]],
        suggested: {
          currency: "GBP" as const,
          delimiter: "auto" as const,
          dateColumn: "Date",
          dateFormat: "iso" as const,
          descriptionColumn: "Description",
          amountMode: "signed" as const,
          amountColumn: "Amount (GBP)",
        },
      },
    };
  });

  render(
    <ShellProvider value={{ company, companies: [company], email: "studio@example.test" }}>
      <StatementImport
        companyId={company.id}
        companyName={company.name}
        actions={{
          inspect,
          preview: vi.fn(),
          confirm: vi.fn(),
          previewCsv: vi.fn(),
          confirmCsv: vi.fn(),
        }}
      />
    </ShellProvider>,
  );

  fireEvent.change(screen.getByLabelText("Statement file"), {
    target: {
      files: [new File(["Date;Description;Amount (GBP)\n2026-04-01;Coffee;-3.50"], "bank.csv")],
    },
  });
  await screen.findByText("Map CSV columns");

  const accountInput = screen.getByLabelText("Account / wallet name") as HTMLInputElement;
  fireEvent.change(accountInput, { target: { value: "Treasury EUR" } });
  const delimiterSelect = screen.getByLabelText("Column delimiter") as HTMLSelectElement;
  fireEvent.change(delimiterSelect, { target: { value: ";" } });

  expect(accountInput.disabled).toBe(true);
  deferred.resolve?.({
    data: {
      isRevolut: false,
      detectedDelimiter: ";",
      headers: ["Date", "Description", "Amount (GBP)"],
      sampleRows: [["2026-04-01", "Coffee", "-3.50"]],
      suggested: {
        currency: "GBP",
        delimiter: ";",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount (GBP)",
      },
    },
  });

  await vi.waitFor(() => {
    expect(accountInput.disabled).toBe(false);
  });
  expect(accountInput.value).toBe("Treasury EUR");

  // Intentionally clearing the wallet name must stay empty after delimiter reinspection
  fireEvent.change(accountInput, { target: { value: "" } });
  fireEvent.change(delimiterSelect, { target: { value: "\t" } });
  expect(accountInput.disabled).toBe(true);
  deferred.resolve?.({
    data: {
      isRevolut: false,
      detectedDelimiter: ";",
      headers: ["Date", "Description", "Amount (GBP)"],
      sampleRows: [["2026-04-01", "Coffee", "-3.50"]],
      suggested: {
        currency: "GBP",
        delimiter: "\t",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount (GBP)",
      },
    },
  });
  await vi.waitFor(() => {
    expect(accountInput.disabled).toBe(false);
  });
  expect(accountInput.value).toBe("");
});
