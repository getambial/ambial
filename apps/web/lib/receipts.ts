import {
  type Currency,
  isCurrency,
  parseMoney,
  type SerializedMoney,
  serializeMoney,
} from "@ambial/core/money";

export const RECEIPT_MAX_BYTES = 5 * 1024 * 1024;

export type ReceiptExtractionSource = "pdf-text" | "filename" | "manual";

export type ReceiptDocumentKind = "purchase" | "refund";

export type ReceiptExtractedMetadata = {
  source: ReceiptExtractionSource;
  extractorId?: string;
  documentKind?: ReceiptDocumentKind;
  supplier?: string;
  date?: string;
  total?: SerializedMoney;
  vat?: SerializedMoney;
  reference?: string;
};

export type Receipt = {
  id: string;
  fileName: string;
  contentType: string;
  uploadedAt: string;
  transactionId: string | null;
  personalExpenseId?: string | null;
  extracted?: ReceiptExtractedMetadata | null;
};

export type ReceiptMatchDismissal = {
  receiptId: string;
  transactionId: string;
  dismissedAt: string;
};

export type ReceiptMetadataUpdateInput = {
  supplier?: string | null;
  date?: string | null;
  currency?: string | null;
  totalAmount?: string | null;
  vatAmount?: string | null;
  reference?: string | null;
  documentKind?: ReceiptDocumentKind | null;
};

function isValidIsoCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function optionalTrimmedString(value: unknown, fieldName: string): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") {
    throw new Error(`${fieldName} must be text.`);
  }
  return value.trim();
}

/**
 * Validates and normalises user-edited receipt metadata using exact `bigint` minor units.
 * Rejects malformed non-string field types instead of silently clearing data.
 * Returns `null` when all fields are explicitly cleared.
 */
export function normalizeManualReceiptMetadata(
  input: ReceiptMetadataUpdateInput,
): ReceiptExtractedMetadata | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Receipt details must be an object.");
  }

  const supplier = optionalTrimmedString(input.supplier, "Supplier");
  if (supplier.length > 120) {
    throw new Error("Supplier name must be 120 characters or fewer.");
  }

  const date = optionalTrimmedString(input.date, "Date");
  if (date && !isValidIsoCalendarDate(date)) {
    throw new Error("Receipt date must be a valid YYYY-MM-DD calendar date.");
  }

  const reference = optionalTrimmedString(input.reference, "Reference");
  if (reference.length > 64) {
    throw new Error("Reference must be 64 characters or fewer.");
  }

  const rawTotal = optionalTrimmedString(input.totalAmount, "Total amount");
  const rawVat = optionalTrimmedString(input.vatAmount, "VAT amount");
  const rawCurrency = optionalTrimmedString(input.currency, "Currency").toUpperCase();

  let total: SerializedMoney | undefined;
  let vat: SerializedMoney | undefined;

  if (rawVat && !rawTotal) {
    throw new Error("Enter the receipt total before setting a VAT amount.");
  }

  if (rawTotal) {
    if (!rawCurrency || !isCurrency(rawCurrency)) {
      throw new Error("Choose a supported ISO currency for the receipt amount.");
    }
    const currency: Currency = rawCurrency;
    const parsedTotal = parseMoney(rawTotal, currency);
    if (parsedTotal.minorUnits <= 0n) {
      throw new Error("Receipt total must be greater than zero.");
    }
    total = serializeMoney(parsedTotal);

    if (rawVat) {
      const parsedVat = parseMoney(rawVat, currency);
      if (parsedVat.minorUnits < 0n) {
        throw new Error("VAT amount cannot be negative.");
      }
      if (parsedVat.minorUnits >= BigInt(total.minorUnits)) {
        throw new Error("VAT amount must be smaller than the receipt total.");
      }
      if (parsedVat.minorUnits > 0n) {
        vat = serializeMoney(parsedVat);
      }
    }
  }

  const documentKind: ReceiptDocumentKind | undefined =
    input.documentKind === "refund"
      ? "refund"
      : input.documentKind === "purchase" ||
          input.documentKind === undefined ||
          input.documentKind === null
        ? undefined
        : (() => {
            throw new Error("Invalid receipt document kind.");
          })();

  if (!supplier && !date && !total && !vat && !reference && !documentKind) {
    return null;
  }

  return {
    source: "manual",
    ...(documentKind ? { documentKind } : {}),
    ...(supplier ? { supplier } : {}),
    ...(date ? { date } : {}),
    ...(total ? { total } : {}),
    ...(vat ? { vat } : {}),
    ...(reference ? { reference } : {}),
  };
}
