import {
  type Currency,
  parseMoney,
  serializeMoney,
  type SerializedMoney,
} from "@ambial/core/money";
import type { ReceiptExtractedMetadata } from "./receipts";

const MONTHS: Readonly<Record<string, string>> = Object.freeze({
  jan: "01",
  january: "01",
  feb: "02",
  february: "02",
  mar: "03",
  march: "03",
  apr: "04",
  april: "04",
  may: "05",
  jun: "06",
  june: "06",
  jul: "07",
  july: "07",
  aug: "08",
  august: "08",
  sep: "09",
  sept: "09",
  september: "09",
  oct: "10",
  october: "10",
  nov: "11",
  november: "11",
  dec: "12",
  december: "12",
});

function validIsoDate(year: number, month: number, day: number): string | null {
  if (year < 2000 || year > 2099 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const iso = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const parsed = new Date(`${iso}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === iso
    ? iso
    : null;
}

function extractDatesFromLine(line: string): string[] {
  const results: string[] = [];

  for (const m of line.matchAll(/\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/g)) {
    const iso = validIsoDate(Number(m[1]), Number(m[2]), Number(m[3]));
    if (iso) results.push(iso);
  }
  for (const m of line.matchAll(/\b(\d{1,2})[-/.](\d{1,2})[-/.](20\d{2})\b/g)) {
    const iso = validIsoDate(Number(m[3]), Number(m[2]), Number(m[1]));
    if (iso) results.push(iso);
  }
  for (const m of line.matchAll(
    /\b(\d{1,2})(?:st|nd|rd|th)?\s+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)[,]?\s+(20\d{2})\b/gi,
  )) {
    const monthKey = m[2]?.toLowerCase() ?? "";
    const month = MONTHS[monthKey];
    if (month) {
      const iso = validIsoDate(Number(m[3]), Number(month), Number(m[1]));
      if (iso) results.push(iso);
    }
  }
  for (const m of line.matchAll(
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?[,]?\s+(20\d{2})\b/gi,
  )) {
    const monthKey = m[1]?.toLowerCase() ?? "";
    const month = MONTHS[monthKey];
    if (month) {
      const iso = validIsoDate(Number(m[3]), Number(month), Number(m[2]));
      if (iso) results.push(iso);
    }
  }
  return results;
}

function symbolToCurrency(raw: string): Currency | null {
  const token = raw.trim().toUpperCase();
  if (token === "£" || token === "GBP") return "GBP";
  if (token === "€" || token === "EUR") return "EUR";
  if (token === "$" || token === "US$" || token === "USD") return "USD";
  return null;
}

function parseExactMoney(rawNumber: string, currency: Currency): SerializedMoney | null {
  const cleaned = rawNumber.replace(/,/g, "").trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(cleaned)) return null;
  try {
    const money = parseMoney(cleaned, currency);
    if (money.minorUnits <= 0n) return null;
    return serializeMoney(money);
  } catch {
    return null;
  }
}

function extractMoneyFromLine(line: string, fallbackCurrency?: Currency): SerializedMoney[] {
  const matches: SerializedMoney[] = [];

  // Currency prefix: £120.00, GBP 120.00, €1,250.50, US$49.00, $19.99
  for (const m of line.matchAll(
    /(?:^|[^\p{L}\p{N}])(US\$|£|€|\$|\bGBP\b|\bEUR\b|\bUSD\b)\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{2}))(?![\p{N}])/giu,
  )) {
    const currency = symbolToCurrency(m[1] ?? "");
    if (!currency) continue;
    const raw = `${m[2]}.${m[3]}`;
    const parsed = parseExactMoney(raw, currency);
    if (parsed) matches.push(parsed);
  }

  // Currency suffix: 120.00 GBP, 49.99 EUR, 19.00 USD
  for (const m of line.matchAll(
    /(?:^|[^\p{L}\p{N}])(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{2}))\s*(GBP|EUR|USD|£|€|\$)(?![\p{L}\p{N}])/giu,
  )) {
    const currency = symbolToCurrency(m[3] ?? "");
    if (!currency) continue;
    const raw = `${m[1]}.${m[2]}`;
    const parsed = parseExactMoney(raw, currency);
    if (parsed) matches.push(parsed);
  }

  // Bare decimal on a clearly labelled line when document currency is known
  if (matches.length === 0 && fallbackCurrency) {
    for (const m of line.matchAll(
      /(?:^|[^\p{L}\p{N}])(\d{1,3}(?:,\d{3})+|\d+)\.(\d{2})(?![\p{N}%])/gu,
    )) {
      const parsed = parseExactMoney(`${m[1]}.${m[2]}`, fallbackCurrency);
      if (parsed) matches.push(parsed);
    }
  }

  return matches;
}

function detectDocumentCurrency(lines: readonly string[]): Currency | undefined {
  const counts: Record<Currency, number> = { GBP: 0, EUR: 0, USD: 0 } as Record<Currency, number>;
  for (const line of lines) {
    for (const m of extractMoneyFromLine(line)) {
      counts[m.currency] = (counts[m.currency] ?? 0) + 1;
    }
  }
  const ranked = (["GBP", "EUR", "USD"] as const)
    .map((code) => ({ code, count: counts[code] ?? 0 }))
    .filter((item) => item.count > 0)
    .sort((a, b) => b.count - a.count);
  return ranked[0]?.code;
}

function extractDate(lines: readonly string[], fileName: string): string | undefined {
  let dueDateFallback: string | undefined;
  let bodyFallback: string | undefined;

  for (const line of lines) {
    const dates = extractDatesFromLine(line);
    if (!dates.length) continue;
    const lower = line.toLowerCase();
    const isDue = /\b(due\s*date|payment\s*due|pay\s*by|valid\s*until)\b/.test(lower);
    const isIssue =
      /\b(invoice\s*date|date\s*of\s*issue|issue\s*date|date\s*paid|paid\s*on|payment\s*date|receipt\s*date|tax\s*point|date\s*:)\b/.test(
        lower,
      );
    if (isIssue && !isDue) return dates[0];
    if (isDue) {
      if (!dueDateFallback) dueDateFallback = dates[0];
      continue;
    }
    if (!bodyFallback) bodyFallback = dates[0];
  }

  if (bodyFallback) return bodyFallback;
  const fromFile = extractDatesFromLine(fileName.replace(/_/g, "-"))[0];
  return fromFile ?? dueDateFallback;
}

function extractTotalAndVat(
  lines: readonly string[],
  fileName: string,
): { total?: SerializedMoney; vat?: SerializedMoney } {
  const docCurrency = detectDocumentCurrency(lines);
  let strongTotal: SerializedMoney | undefined;
  let genericTotal: SerializedMoney | undefined;
  let maxExplicit: SerializedMoney | undefined;
  let vat: SerializedMoney | undefined;

  for (const line of lines) {
    const explicit = extractMoneyFromLine(line);
    for (const money of explicit) {
      if (
        !maxExplicit ||
        (money.currency === maxExplicit.currency &&
          BigInt(money.minorUnits) > BigInt(maxExplicit.minorUnits))
      ) {
        maxExplicit = money;
      }
    }

    const lower = line.toLowerCase();
    const amounts = explicit.length > 0 ? explicit : extractMoneyFromLine(line, docCurrency);
    if (!amounts.length) continue;
    const lastAmount = amounts.at(-1);
    if (!lastAmount) continue;

    const isVatLine =
      /\b(vat|tax)\b/.test(lower) &&
      !/\b(vat\s*(no|num|number|reg|registration|id)|tax\s*(id|invoice)|ex(?:cl\.?)?\s*vat|inc(?:l\.?)?\s*vat|excluding\s*vat|including\s*vat)\b/.test(
        lower,
      );
    if (isVatLine && !vat) {
      vat = lastAmount;
      continue;
    }

    const isExcludedTotal =
      /\b(sub[\s-]?total|net\s*total|net\s*amount|ex(?:cl\.?)?\s*vat|excluding\s*vat|total\s*vat|total\s*tax|discount)\b/.test(
        lower,
      );
    if (isExcludedTotal) continue;

    if (
      /\b(amount\s*paid|total\s*paid|amount\s*due|total\s*due|grand\s*total|balance\s*due|invoice\s*total|total\s*inc(?:l\.?)?\s*vat)\b/.test(
        lower,
      )
    ) {
      strongTotal = lastAmount;
    } else if (/\btotal\b/.test(lower)) {
      genericTotal = lastAmount;
    }
  }

  let total = strongTotal ?? genericTotal ?? maxExplicit;
  if (!total) {
    const fileAmounts = extractMoneyFromLine(fileName.replace(/_/g, " "));
    total = fileAmounts.at(-1);
  }

  // Only keep VAT if it is strictly smaller than total in the same currency.
  if (vat && total) {
    if (vat.currency !== total.currency || BigInt(vat.minorUnits) >= BigInt(total.minorUnits)) {
      vat = undefined;
    }
  }

  return { ...(total ? { total } : {}), ...(vat ? { vat } : {}) };
}

function extractReference(lines: readonly string[]): string | undefined {
  for (const line of lines) {
    const match =
      /\b(?:invoice|receipt|order|document)\s*(?:number|no\.?|#|ref(?:erence)?)[\s:#-]*([A-Z0-9][A-Z0-9/_-]{2,31})\b/i.exec(
        line,
      );
    const candidate = match?.[1]?.trim();
    if (
      candidate &&
      /\d/.test(candidate) &&
      !/^(date|paid|total|due|from|number)$/i.test(candidate)
    ) {
      return candidate;
    }
  }
  return undefined;
}

const GENERIC_HEADER_LINE =
  /^(tax\s+invoice|vat\s+invoice|invoice|receipt|bill|statement|page\s+\d+|bill\s+to|billed\s+to|sold\s+to|from|to|date|due\s+date|invoice\s+number|invoice\s+date|summary|description|qty|quantity|amount|total|subtotal|vat|payment|paid|copy)$/i;

function extractSupplierFromText(lines: readonly string[]): string | undefined {
  for (const raw of lines.slice(0, 10)) {
    const line = raw.replace(/\s+/g, " ").trim();
    if (line.length < 2 || line.length > 80) continue;
    if (GENERIC_HEADER_LINE.test(line)) continue;
    if (/^(https?:\/\/|www\.|[^@\s]+@[^@\s]+\.[^@\s]+)/i.test(line)) continue;
    if (/^(vat|tax|company|reg|tel|phone|fax|iban|bic|swift|sort\s*code|account)/i.test(line)) {
      continue;
    }
    if (/^[\d\s/.,£€$+-]+$/.test(line)) continue;
    if (extractDatesFromLine(line).length > 0 && line.length < 25) continue;
    if (!/[a-zA-Z]{2,}/.test(line)) continue;
    return line;
  }
  return undefined;
}

const FILENAME_NOISE = new Set([
  "invoice",
  "inv",
  "receipt",
  "rcpt",
  "bill",
  "statement",
  "tax",
  "vat",
  "payment",
  "paid",
  "order",
  "pdf",
  "jpg",
  "jpeg",
  "png",
  "gbp",
  "eur",
  "usd",
  "copy",
  "scan",
  "document",
  "doc",
  "file",
  "img",
  "photo",
]);

function extractSupplierFromFileName(fileName: string): string | undefined {
  const withoutExt = fileName.replace(/\.[a-z0-9]{2,5}$/i, "");
  const withoutDates = withoutExt
    .replace(/\b20\d{2}[-_.]?\d{2}[-_.]?\d{2}\b/g, " ")
    .replace(/\b\d{2}[-_.]\d{2}[-_.]20\d{2}\b/g, " ");
  const tokens = withoutDates
    .split(/[\s_.\-/]+/)
    .map((token) => token.trim())
    .filter(
      (token) =>
        token.length >= 2 &&
        /[a-zA-Z]{2,}/.test(token) &&
        !FILENAME_NOISE.has(token.toLowerCase()) &&
        !/^(?:inv|rcpt|ref|no)?\d+$/i.test(token),
    );
  if (!tokens.length) return undefined;
  return tokens.slice(0, 4).join(" ").slice(0, 80);
}

/**
 * Deterministically parses supplier, date, total, VAT, and invoice reference from locally
 * extracted PDF text (or falls back to filename hints for images and scanned PDFs).
 * Never uses external APIs or floating-point money math.
 */
export function parseReceiptMetadata(
  rawText: string | null | undefined,
  fileName: string,
): ReceiptExtractedMetadata | null {
  const lines = (rawText ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  const hasText = lines.length > 0;
  const date = extractDate(lines, fileName);
  const { total, vat } = extractTotalAndVat(lines, fileName);
  const reference = hasText ? extractReference(lines) : undefined;
  const supplier =
    (hasText ? extractSupplierFromText(lines) : undefined) ?? extractSupplierFromFileName(fileName);

  if (!supplier && !date && !total && !vat && !reference) return null;

  return {
    source: hasText ? "pdf-text" : "filename",
    ...(supplier ? { supplier } : {}),
    ...(date ? { date } : {}),
    ...(total ? { total } : {}),
    ...(vat ? { vat } : {}),
    ...(reference ? { reference } : {}),
  };
}
