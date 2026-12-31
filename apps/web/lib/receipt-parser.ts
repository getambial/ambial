import {
  type Currency,
  currencies,
  currencyDecimals,
  isCurrency,
  parseMoney,
  type SerializedMoney,
  serializeMoney,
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

const ISO_CODES_PATTERN = [...currencies].sort((a, b) => b.length - a.length).join("|");

// Matches strictly formatted numbers without consuming unrelated trailing tokens after spaces:
// - Fractional numbers with optional consistent thousands groups (1,250.50 | 1.250,50 | 1 250,50 | 12.500)
// - Or whole numbers with optional thousands groups (15,000 | 15000) for zero-decimal currencies.
const NUMBER_TOKEN =
  "(?:\\d{1,3}(?:[,\\u00a0 ]\\d{3})+\\.\\d{2,3}|\\d{1,3}(?:[.\\u00a0 ]\\d{3})+,\\d{2,3}|\\d+[.,]\\d{2,3}|\\d{1,3}(?:[,\\u00a0 ]\\d{3})+|\\d+)";

const PREFIX_CURRENCY_RE = new RegExp(
  `(?:^|[^\\p{L}\\p{N}])(-)?[ \\t]*(US\\$|CA\\$|A\\$|NZ\\$|HK\\$|S\\$|£|€|\\$|¥|\\b(?:${ISO_CODES_PATTERN})\\b)[ \\t]*(-)?[ \\t]*(${NUMBER_TOKEN})(?![\\p{N}])`,
  "gu",
);

const SUFFIX_CURRENCY_RE = new RegExp(
  `(?:^|[^\\p{L}\\p{N}])(-)?[ \\t]*(${NUMBER_TOKEN})[ \\t]*(£|€|\\$|¥|\\b(?:${ISO_CODES_PATTERN})\\b)(?![\\p{L}\\p{N}])`,
  "gu",
);

const BARE_DECIMAL_RE =
  /(?:^|[^\p{L}\p{N}])(-)?(\d{1,3}(?:[,\u00a0 ]\d{3})+\.\d{2,3}|\d{1,3}(?:[.\u00a0 ]\d{3})+,\d{2,3}|\d+[.,]\d{2,3})(?![\p{N}%])/gu;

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

function symbolToCurrency(raw: string, rawNumber: string): Currency | null {
  const token = raw.trim().toUpperCase();
  if (token === "£") return "GBP";
  if (token === "€") return "EUR";
  if (token === "$" || token === "US$") return "USD";
  if (token === "CA$") return "CAD";
  if (token === "A$") return "AUD";
  if (token === "NZ$") return "NZD";
  if (token === "HK$") return "HKD";
  if (token === "S$") return "SGD";
  // `¥` is used for both zero-decimal JPY (¥15,000) and 2-decimal CNY (¥120.00).
  if (token === "¥") return /[.,]\d{2}$/.test(rawNumber.trim()) ? "CNY" : "JPY";
  if (isCurrency(token)) return token;
  return null;
}

type ParsedLineAmount = {
  money: SerializedMoney;
  negative: boolean;
};

/**
 * Normalises UK/US (`1,250.50`, `12.500`) and European (`1.250,50`, `1 250,50`, `120,50`)
 * number strings into canonical `@ambial/core/money` decimals without floating-point conversion.
 */
function parseExactCurrencyAmount(
  rawNumber: string,
  currency: Currency,
  negative: boolean,
): ParsedLineAmount | null {
  const expectedDecimals = currencyDecimals(currency);
  const trimmed = rawNumber.trim();
  if (!trimmed) return null;

  if (expectedDecimals === 0) {
    if (!/^(?:\d+|\d{1,3}(?:[,. \u00a0]\d{3})+)$/.test(trimmed)) return null;
    const digits = trimmed.replace(/[,. \u00a0]/g, "");
    try {
      const money = parseMoney(digits, currency);
      if (money.minorUnits <= 0n) return null;
      return { money: serializeMoney(money), negative };
    } catch {
      return null;
    }
  }

  // Currencies with fractional minor units require an explicit decimal fraction matching
  // the currency's ISO scale (avoids mistaking dates, invoice numbers, or years for totals).
  const fracMatch = new RegExp(`^(.*)([.,])(\\d{${expectedDecimals}})$`).exec(trimmed);
  if (!fracMatch) return null;

  const wholePart = fracMatch[1] ?? "";
  const decimalSep = fracMatch[2];
  const fracPart = fracMatch[3];
  if (!wholePart || !decimalSep || !fracPart) return null;

  // For 3-decimal currencies (e.g. KWD, BHD), bare `\d{1,3},\d{3}` like `KWD 1,250` is
  // ambiguous with an English thousands separator (1250 vs 1.250); only accept comma decimal
  // when dot-thousands grouping is also present (e.g. `1.250,500`).
  if (expectedDecimals === 3 && decimalSep === "," && !wholePart.includes(".")) {
    return null;
  }

  // Validate thousands grouping in the whole part is consistent with the decimal separator.
  if (decimalSep === ".") {
    if (wholePart.includes(".") || !/^(?:\d+|\d{1,3}(?:[, \u00a0]\d{3})+)$/.test(wholePart))
      return null;
  } else if (decimalSep === ",") {
    if (wholePart.includes(",") || !/^(?:\d+|\d{1,3}(?:[. \u00a0]\d{3})+)$/.test(wholePart))
      return null;
  } else {
    return null;
  }

  const normalizedWhole = wholePart.replace(/[,. \u00a0]/g, "");
  try {
    const money = parseMoney(`${normalizedWhole}.${fracPart}`, currency);
    if (money.minorUnits <= 0n) return null;
    return { money: serializeMoney(money), negative };
  } catch {
    return null;
  }
}

function extractMoneyFromLine(line: string, fallbackCurrency?: Currency): ParsedLineAmount[] {
  const matches: ParsedLineAmount[] = [];

  for (const m of line.matchAll(PREFIX_CURRENCY_RE)) {
    const rawNumber = m[4] ?? "";
    const currency = symbolToCurrency(m[2] ?? "", rawNumber);
    if (!currency) continue;
    const negative = Boolean(m[1] || m[3]);
    const parsed = parseExactCurrencyAmount(rawNumber, currency, negative);
    if (parsed) matches.push(parsed);
  }

  for (const m of line.matchAll(SUFFIX_CURRENCY_RE)) {
    const rawNumber = m[2] ?? "";
    const currency = symbolToCurrency(m[3] ?? "", rawNumber);
    if (!currency) continue;
    const negative = Boolean(m[1]);
    const parsed = parseExactCurrencyAmount(rawNumber, currency, negative);
    if (parsed) matches.push(parsed);
  }

  // Bare decimal on a clearly labelled line when document currency is known.
  if (matches.length === 0 && fallbackCurrency) {
    for (const m of line.matchAll(BARE_DECIMAL_RE)) {
      const negative = Boolean(m[1]);
      const parsed = parseExactCurrencyAmount(m[2] ?? "", fallbackCurrency, negative);
      if (parsed) matches.push(parsed);
    }
  }

  return matches;
}

function detectDocumentCurrency(lines: readonly string[]): Currency | undefined {
  const counts = new Map<Currency, number>();
  for (const line of lines) {
    for (const { money } of extractMoneyFromLine(line)) {
      counts.set(money.currency, (counts.get(money.currency) ?? 0) + 1);
    }
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  return ranked[0]?.[0];
}

const REFUND_HEADER_RE =
  /\b(credit\s*note|credit\s*memo|refund\s*(?:receipt|confirmation|invoice|advice)|gutschrift|creditnota|nota\s+de\s+cr[eé]dito)\b/i;

function detectRefundDocument(lines: readonly string[], fileName: string): boolean {
  if (REFUND_HEADER_RE.test(fileName.replace(/[_-]+/g, " "))) return true;
  for (const line of lines.slice(0, 15)) {
    if (REFUND_HEADER_RE.test(line)) return true;
  }
  return false;
}

function extractDate(lines: readonly string[], fileName: string): string | undefined {
  let dueDateFallback: string | undefined;
  let bodyFallback: string | undefined;

  for (const line of lines) {
    const dates = extractDatesFromLine(line);
    if (!dates.length) continue;
    const lower = line.toLowerCase();
    const isDue =
      /\b(due\s*date|date\s*due|payment\s*due|pay\s*by|valid\s*until|zahlungsziel|f[aä]lligkeitsdatum|vervaldatum|date\s+d['’][eé]ch[eé]ance)\b/.test(
        lower,
      );
    const isIssue =
      /\b(invoice\s*date|date\s*of\s*issue|issue\s*date|date\s*paid|paid\s*on|payment\s*date|receipt\s*date|credit\s*note\s*date|refund\s*date|date\s*of\s*purchase|purchase\s*date|tax\s*point|rechnungsdatum|factuurdatum|date\s+de\s+facture|date\s*:)\b/.test(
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
): { total?: SerializedMoney; vat?: SerializedMoney; negativeTotal: boolean } {
  const docCurrency = detectDocumentCurrency(lines);
  let strongTotal: ParsedLineAmount | undefined;
  let genericTotal: ParsedLineAmount | undefined;
  let maxExplicit: ParsedLineAmount | undefined;
  let vat: SerializedMoney | undefined;

  for (const line of lines) {
    const explicit = extractMoneyFromLine(line);
    for (const item of explicit) {
      if (
        !maxExplicit ||
        (item.money.currency === maxExplicit.money.currency &&
          BigInt(item.money.minorUnits) > BigInt(maxExplicit.money.minorUnits))
      ) {
        maxExplicit = item;
      }
    }

    const lower = line.toLowerCase();
    const amounts = explicit.length > 0 ? explicit : extractMoneyFromLine(line, docCurrency);
    if (!amounts.length) continue;
    const lastAmount = amounts.at(-1);
    if (!lastAmount) continue;

    const isVatLine =
      /\b(vat|tax|mwst|ust|btw|tva)\b/.test(lower) &&
      !/\b(vat\s*(no|num|number|reg|registration|id)|tax\s*(id|invoice)|ex(?:cl\.?)?\s*vat|inc(?:l\.?)?\s*vat|excluding\s*vat|including\s*vat)\b/.test(
        lower,
      );
    if (isVatLine && !vat) {
      vat = lastAmount.money;
      continue;
    }

    const isExcludedTotal =
      /\b(sub[\s-]?total|net\s*total|net\s*amount|ex(?:cl\.?)?\s*vat|excluding\s*vat|total\s*vat|total\s*tax|discount)\b/.test(
        lower,
      );
    if (isExcludedTotal) continue;

    if (
      /\b(amount\s*paid|total\s*paid|amount\s*due|total\s*due|grand\s*total|balance\s*due|invoice\s*total|credit\s*total|refund\s*(?:total|amount)|total\s*refunded|total\s*inc(?:l\.?)?\s*vat|gesamtbetrag|rechnungsbetrag)\b/.test(
        lower,
      )
    ) {
      strongTotal = lastAmount;
    } else if (/\b(total|summe|totaal)\b/.test(lower)) {
      genericTotal = lastAmount;
    }
  }

  let chosen = strongTotal ?? genericTotal ?? maxExplicit;
  if (!chosen) {
    const fileAmounts = extractMoneyFromLine(fileName.replace(/_/g, " "));
    chosen = fileAmounts.at(-1);
  }

  const total = chosen?.money;
  const negativeTotal = Boolean(chosen?.negative);

  // Only keep VAT if it is strictly smaller than total in the same currency.
  if (vat && total) {
    if (vat.currency !== total.currency || BigInt(vat.minorUnits) >= BigInt(total.minorUnits)) {
      vat = undefined;
    }
  }

  return {
    ...(total ? { total } : {}),
    ...(vat ? { vat } : {}),
    negativeTotal,
  };
}

function extractReference(lines: readonly string[]): string | undefined {
  for (const line of lines) {
    const match =
      /\b(?:(?:invoice|credit\s*note|receipt|order|document)\s*(?:number|no\.?|#|ref(?:erence)?)|rechnungsnummer|rechnungs-?nr\.?|factuurnummer|num[eé]ro\s+de\s+facture)[\s:#-]*([A-Z0-9][A-Z0-9/_-]{2,31})\b/i.exec(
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
  /^(tax\s+invoice|vat\s+invoice|credit\s+note|credit\s+memo|invoice|receipt|tax\s+receipt|vat\s+receipt|payment\s+receipt|sales\s+receipt|order\s+confirmation|booking\s+confirmation(?:\s*(?:&|and)\s*vat\s+receipt)?|bill|statement|rechnung|gutschrift|facture|avoir|factuur|creditnota|page\s+\d+(?:\s*(?:of|\/)\s*\d+)?|bill\s+to|billed\s+to|sold\s+to|from|to|date|due\s+date|invoice\s+number|invoice\s+date|summary|description|qty|quantity|amount|total|subtotal|vat|payment|paid|copy)$/i;

const METADATA_LABEL_PREFIX =
  /^(?:(?:invoice|credit\s*note|receipt|order|document|booking|payment|tax|vat|company|reg(?:istration)?|customer|client|account|page|date|due\s*date|issue\s*date)\b(?:\s+(?:number|no\.?|#|ref(?:erence)?|date|of\s+issue|of\s+purchase|due|id|paid|reg(?:istration)?|[A-Z]{2}\s?\d{3,})|\s*[:#])|(?:rechnungsnummer|rechnungs-?nr\.?|rechnungsdatum|zahlungsziel|factuurnummer|factuurdatum|num[eé]ro\s+de\s+facture|date\s+de\s+facture|iban|sort\s*code)\b|(?:tel|phone|fax)\b\s*(?:[:#+.]|\d)|(?:bic|swift)\b\s*(?:[:#/]|code\b))/i;

function extractSupplierFromText(lines: readonly string[]): string | undefined {
  for (const raw of lines.slice(0, 12)) {
    const line = raw.replace(/\s+/g, " ").trim();
    if (line.length < 2 || line.length > 80) continue;
    if (GENERIC_HEADER_LINE.test(line)) continue;
    if (METADATA_LABEL_PREFIX.test(line)) continue;
    if (/^(https?:\/\/|www\.|[^@\s]+@[^@\s]+\.[^@\s]+)/i.test(line)) continue;
    if (/^[\d\s/.,£€$¥+-]+$/.test(line)) continue;
    if (extractDatesFromLine(line).length > 0 && line.length < 40) continue;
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
  "credit",
  "note",
  "refund",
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
  "chf",
  "cad",
  "aud",
  "jpy",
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
 * Deterministically parses supplier, date, total, VAT, reference, and refund/credit-note kind
 * from locally extracted PDF text (or falls back to filename hints for images and scanned PDFs).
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
  const { total, vat, negativeTotal } = extractTotalAndVat(lines, fileName);
  const reference = hasText ? extractReference(lines) : undefined;
  const supplier =
    (hasText ? extractSupplierFromText(lines) : undefined) ?? extractSupplierFromFileName(fileName);
  const isRefund = negativeTotal || detectRefundDocument(lines, fileName);

  if (!supplier && !date && !total && !vat && !reference) return null;

  return {
    source: hasText ? "pdf-text" : "filename",
    ...(isRefund ? { documentKind: "refund" } : {}),
    ...(supplier ? { supplier } : {}),
    ...(date ? { date } : {}),
    ...(total ? { total } : {}),
    ...(vat ? { vat } : {}),
    ...(reference ? { reference } : {}),
  };
}
