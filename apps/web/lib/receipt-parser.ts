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
  januar: "01",
  januari: "01",
  janvier: "01",
  feb: "02",
  february: "02",
  februar: "02",
  februari: "02",
  février: "02",
  fevrier: "02",
  mar: "03",
  march: "03",
  märz: "03",
  maerz: "03",
  maart: "03",
  mars: "03",
  apr: "04",
  april: "04",
  avril: "04",
  may: "05",
  mai: "05",
  mei: "05",
  jun: "06",
  june: "06",
  juni: "06",
  juin: "06",
  jul: "07",
  july: "07",
  juli: "07",
  juillet: "07",
  aug: "08",
  august: "08",
  augustus: "08",
  août: "08",
  aout: "08",
  sep: "09",
  sept: "09",
  september: "09",
  septembre: "09",
  oct: "10",
  october: "10",
  okt: "10",
  oktober: "10",
  octobre: "10",
  nov: "11",
  november: "11",
  novembre: "11",
  dec: "12",
  december: "12",
  dez: "12",
  dezember: "12",
  décembre: "12",
  decembre: "12",
});

const MONTH_NAMES_PATTERN = Object.keys(MONTHS)
  .sort((a, b) => b.length - a.length)
  .join("|");

const DAY_MONTH_YEAR_RE = new RegExp(
  `\\b(\\d{1,2})(?:st|nd|rd|th|\\.)?\\s+(${MONTH_NAMES_PATTERN})(?:\\s*,\\s*|\\s+)(20\\d{2})(?!\\d)`,
  "gi",
);

const MONTH_DAY_YEAR_RE = new RegExp(
  `\\b(${MONTH_NAMES_PATTERN})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:\\s*,\\s*|\\s+)(20\\d{2})(?!\\d)`,
  "gi",
);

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

  for (const m of line.matchAll(/\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/g)) {
    const iso = validIsoDate(Number(m[1]), Number(m[2]), Number(m[3]));
    if (iso) results.push(iso);
  }
  for (const m of line.matchAll(/\b(\d{1,2})[-/.](\d{1,2})[-/.](20\d{2})(?!\d)/g)) {
    const first = Number(m[1]);
    const second = Number(m[2]);
    const year = Number(m[3]);
    // Prefer DD/MM/YYYY (UK/EU); fall back to unambiguous US MM/DD/YYYY when second > 12.
    const iso = validIsoDate(year, second, first) ?? validIsoDate(year, first, second);
    if (iso) results.push(iso);
  }
  for (const m of line.matchAll(DAY_MONTH_YEAR_RE)) {
    const monthKey = m[2]?.toLowerCase() ?? "";
    const month = MONTHS[monthKey];
    if (month) {
      const iso = validIsoDate(Number(m[3]), Number(month), Number(m[1]));
      if (iso) results.push(iso);
    }
  }
  for (const m of line.matchAll(MONTH_DAY_YEAR_RE)) {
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
  const positioned: Array<{ start: number; end: number; item: ParsedLineAmount }> = [];

  for (const m of line.matchAll(PREFIX_CURRENCY_RE)) {
    const rawNumber = m[4] ?? "";
    const currency = symbolToCurrency(m[2] ?? "", rawNumber);
    if (!currency) continue;
    const negative = Boolean(m[1] || m[3]);
    const parsed = parseExactCurrencyAmount(rawNumber, currency, negative);
    if (parsed) {
      const start = m.index ?? 0;
      positioned.push({ start, end: start + m[0].length, item: parsed });
    }
  }

  for (const m of line.matchAll(SUFFIX_CURRENCY_RE)) {
    const rawNumber = m[2] ?? "";
    const currency = symbolToCurrency(m[3] ?? "", rawNumber);
    if (!currency) continue;
    const start = m.index ?? 0;
    const end = start + m[0].length;
    // Skip suffix matches whose number or currency token overlaps an already-parsed prefix match
    // (e.g. `Tax 15% on $ 112.90 $ 16.94` must not also parse `112.90 $`).
    if (positioned.some((span) => start < span.end && end > span.start)) continue;
    const negative = Boolean(m[1]);
    const parsed = parseExactCurrencyAmount(rawNumber, currency, negative);
    if (parsed) positioned.push({ start, end, item: parsed });
  }

  if (positioned.length > 0) {
    positioned.sort((a, b) => a.start - b.start);
    return positioned.map((entry) => entry.item);
  }

  // Bare decimal on a clearly labelled line when document currency is known.
  const bare: ParsedLineAmount[] = [];
  if (fallbackCurrency) {
    for (const m of line.matchAll(BARE_DECIMAL_RE)) {
      const negative = Boolean(m[1]);
      const parsed = parseExactCurrencyAmount(m[2] ?? "", fallbackCurrency, negative);
      if (parsed) bare.push(parsed);
    }
  }

  return bare;
}

const CURRENCY_DECLARATION_RE = new RegExp(
  `\\b(?:currency|w[aä]hrung|valuta|devise)\\b\\s*[:=]?\\s*(${ISO_CODES_PATTERN})\\b`,
  "i",
);

function detectDocumentCurrency(lines: readonly string[]): Currency | undefined {
  const counts = new Map<Currency, number>();
  for (const line of lines) {
    for (const { money } of extractMoneyFromLine(line)) {
      counts.set(money.currency, (counts.get(money.currency) ?? 0) + 1);
    }
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (ranked[0]) return ranked[0][0];

  for (const line of lines) {
    const decl = CURRENCY_DECLARATION_RE.exec(line);
    const code = decl?.[1]?.toUpperCase();
    if (code && isCurrency(code)) return code;
    if (/\bus\s+dollars\b/i.test(line)) return "USD";
    if (/\bpounds\s+sterling\b/i.test(line)) return "GBP";
  }
  return undefined;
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

const DUE_DATE_LABEL_RE =
  /(?:\b(?:due\s*date|date\s*due|payment\s*due|pay\s*by|valid\s*until|date\s+d['’][eé]ch[eé]ance|date\s+limite\s+de\s+paiement)\b|zahlungsziel|f[aä]lligkeitsdatum|vervaldatum)/i;

const ISSUE_DATE_LABEL_RE =
  /(?:\b(?:invoice\s*date|date\s*of\s*issue|issue\s*date|date\s*paid|paid\s*on|payment\s*date|receipt\s*date|credit\s*note\s*date|refund\s*date|date\s*of\s*purchase|purchase\s*date|tax\s*point|date\s+de\s+facture|facture\s+n[°o.]?\s*[a-z0-9/_-]+\s+du|date\s*:)\b|rechnungsdatum|factuurdatum)/i;

function extractDate(lines: readonly string[], fileName: string): string | undefined {
  let dueDateFallback: string | undefined;
  let bodyFallback: string | undefined;
  const dueValueLineIndexes = new Set<number>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const dates = extractDatesFromLine(line);
    const isDue = DUE_DATE_LABEL_RE.test(line);
    const isIssue = ISSUE_DATE_LABEL_RE.test(line);

    if (!dates.length) {
      // Handle PDFs that emit label and value on consecutive lines (e.g. `Invoice Date:\n03/20/2023`).
      if (isIssue && !isDue && line.length <= 40) {
        for (let lookahead = i + 1; lookahead <= Math.min(i + 2, lines.length - 1); lookahead++) {
          const nextLine = lines[lookahead] ?? "";
          if (DUE_DATE_LABEL_RE.test(nextLine)) break;
          const nextDates = extractDatesFromLine(nextLine);
          if (nextDates[0]) return nextDates[0];
        }
      } else if (isDue && line.length <= 40 && i + 1 < lines.length) {
        const nextDates = extractDatesFromLine(lines[i + 1] ?? "");
        if (nextDates[0]) {
          dueValueLineIndexes.add(i + 1);
          if (!dueDateFallback) dueDateFallback = nextDates[0];
        }
      }
      continue;
    }

    if (isIssue && !isDue) return dates[0];
    if (isDue || dueValueLineIndexes.has(i)) {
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
  let totalVat: SerializedMoney | undefined;
  let rateVat: SerializedMoney | undefined;
  let fallbackVat: SerializedMoney | undefined;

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

    const isVatExcluded =
      /\b(vat\s*(no|num|number|reg|registration|id)|tax\s*(id|invoice)|ex(?:cl\.?)?\s*(?:vat|btw|tva|mwst|ust|tax)|inc(?:l\.?)?\s*(?:vat|btw|tva|mwst|ust|tax)|excluding\s*(?:vat|tax)|including\s*(?:vat|tax)|exclusief\s*btw|inclusief\s*btw|ohne\s*(?:mwst|ust|steuer)|hors\s*(?:tva|taxes?)|total\s*ht|sub[\s-]?total|subtotaal|nettobetrag|rechnungssumme\s*ohne)\b/.test(
        lower,
      );
    const isTotalVatLine =
      !isVatExcluded &&
      /\b(total\s*(?:vat|tax)|steuerbetrag|gesamtsteuer|totaal\s*btw|total\s*tva)\b/.test(lower);
    const isRateVatLine =
      !isVatExcluded &&
      !isTotalVatLine &&
      /(?:\b(?:vat|tax|mwst|ust|btw|tva|mehrwertsteuer)\b|(?:^|\d)(?:tva|btw|mwst|vat)\b)/.test(
        lower,
      );
    const isBreakdownVatLine = !isVatExcluded && /\bumsatzsteuer\b/.test(lower);

    if (isTotalVatLine) {
      totalVat = lastAmount.money;
      continue;
    }
    if (isRateVatLine) {
      if (!rateVat) rateVat = lastAmount.money;
      continue;
    }
    if (isBreakdownVatLine) {
      if (!fallbackVat) fallbackVat = lastAmount.money;
      continue;
    }

    const isExcludedTotal =
      /\b(sub[\s-]?total|subtotaal|net\s*total|net\s*amount|total\s*ht|positionssumme|rechnungssumme\s*ohne|gesamtbetrag\s+der\s+(?:zusch|absch)|ex(?:cl\.?)?\s*(?:vat|btw)|excluding\s*vat|exclusief\s*btw|total\s*vat|total\s*tax|discount)\b/.test(
        lower,
      );
    if (isExcludedTotal) continue;

    if (
      /\b(amount\s*paid|total\s*paid|amount\s*due|total\s*due|total\s*amount\s*due|total\s*for\s*this\s*invoice|grand\s*total|balance\s*due|invoice\s*total|factuur\s*totaal|credit\s*total|refund\s*(?:total|amount)|total\s*refunded|total\s*inc(?:l\.?)?\s*vat|total\s*ttc|total\s*facture|somme\s*[àa]\s*payer|montant\s*(?:total\s*)?[àa]\s*payer|gesamtbetrag|rechnungsbetrag|zahlbetrag|bruttosumme|endbetrag|eindbedrag|te\s*betalen)\b/.test(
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
  let vat = totalVat ?? rateVat ?? fallbackVat;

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

function isPlausibleReference(candidate: string | undefined): candidate is string {
  return Boolean(
    candidate &&
      candidate.length >= 3 &&
      candidate.length <= 32 &&
      /\d/.test(candidate) &&
      !/^20\d{2}$/.test(candidate) &&
      !/^(date|paid|total|due|from|number)$/i.test(candidate),
  );
}

function extractReference(lines: readonly string[]): string | undefined {
  for (const line of lines) {
    const match =
      /\b(?:(?:invoice|credit\s*note|receipt|order|document)\s*(?:number|no\.?|#|ref(?:erence)?)|facture\s*n[°o.]?|rechnungsnummer|rechnungs-?nr\.?|factuurnummer|num[eé]ro\s+de\s+facture)[\s:#-]*([A-Z0-9][A-Z0-9/_-]{2,31})\b/i.exec(
        line,
      );
    const candidate = match?.[1]?.trim();
    if (isPlausibleReference(candidate)) return candidate;

    // PDFs that place the value immediately before the label (e.g. `993548900Factuurnummer:`).
    const reversed =
      /\b([A-Z0-9][A-Z0-9/_-]{3,31})\s*(?:factuurnummer|rechnungsnummer|rechnungs-?nr\.?|invoice\s*(?:number|no\.?))\s*[:#]?/i.exec(
        line,
      );
    const reversedCandidate = reversed?.[1]?.trim();
    if (isPlausibleReference(reversedCandidate)) return reversedCandidate;

    // Header form `Invoice INV/2023/03/0008` or ZUGFeRD `Handelsrechnung ... Nr. 471102`.
    const inlineHeader =
      /^(?:invoice|credit\s*note|facture|rechnung)\s+([A-Z0-9]{2,}[/_-][A-Z0-9/_-]{2,28})$/i.exec(
        line,
      ) ??
      (/\b(?:rechnung|handelsrechnung|rechnungskorrektur|gutschrift)\b/i.test(line)
        ? /(?:^|[\s\d])Nr\.?\s*([A-Z0-9][A-Z0-9/_-]{3,31})\b/i.exec(line)
        : null);
    const inlineCandidate = inlineHeader?.[1]?.trim();
    if (isPlausibleReference(inlineCandidate)) return inlineCandidate;
  }
  return undefined;
}

const GENERIC_HEADER_LINE =
  /^(tax\s+invoice|vat\s+invoice|credit\s+note|credit\s+memo|invoice|receipt|tax\s+receipt|vat\s+receipt|payment\s+receipt|sales\s+receipt|order\s+confirmation|booking\s+confirmation(?:\s*(?:&|and)\s*vat\s+receipt)?|hotel\s+details|bill|statement|rechnung|gutschrift|facture|avoir|factuur|kopie\s+factuur|creditnota|page\s+\d+(?:\s*(?:of|\/)\s*\d+)?|seite\s+.*|bill\s+to|billed\s+to|sold\s+to|from|to|date|due\s+date|invoice\s+number|invoice\s+date|summary|description|qty|quantity|amount|total|subtotal|vat|payment|paid|copy)$/i;

const METADATA_LABEL_PREFIX =
  /^(?:(?:invoice|credit\s*note|receipt|order|document|booking|payment|tax|vat|company|reg(?:istration)?|customer|client|account|page|date|due\s*date|issue\s*date)\b(?:\s+(?:number|no\.?|#|ref(?:erence)?|date|of\s+issue|of\s+purchase|due|id|paid|reg(?:istration)?|[A-Z]{2}\s?\d{3,})|\s*[:#])|(?:rechnungsnummer|rechnungs-?nr\.?|rechnungsdatum|zahlungsziel|factuurnummer|factuurdatum|num[eé]ro\s+de\s+facture|date\s+de\s+facture|iban|sort\s*code)\b|(?:tel|phone|fax)\b\s*(?:[:#+.]|\d)|(?:bic|swift)\b\s*(?:[:#/]|code\b))/i;

const LEGAL_ENTITY_SUFFIX_RE =
  /\b(?:ltd|limited|inc|llc|llp|plc|corp|corporation|gmbh|ag|kg|ohg|ug|b\.v|bv|n\.v|nv|s\.a\.s|sas|sarl|s\.a\.r\.l|s\.a|pty|pvt|ab|aps|oy|s\.l|s\.r\.l)\.?$/i;

const TABLE_HEADER_WORDS_RE =
  /\b(description|quantity|qty|unit\s*price|taxes|amount|artikel|aantal|prijs|omschrijving|bedrag|hoeveelheid|d[eé]signation|montant|menge|beschreibung|einzelpreis|gesamtpreis)\b/gi;

const BUYER_SECTION_START_RE =
  /^(?:bill\s*to|billed\s*to|billing\s*address|shipping\s*address|sold\s*to|(?:customer|client)(?!\s*(?:id|no\.?|number|ref(?:erence)?|code|account)\b)|k[aä]ufer|empf[aä]nger|factuuradres|afleveradres)\b/i;

function isPlausibleSupplierLine(raw: string): string | null {
  const line = raw
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\s*[:|]\s*$/, "");
  if (line.length < 2 || line.length > 80) return null;
  const strippedPunct = line.replace(/[.!:]+$/, "").trim();
  if (GENERIC_HEADER_LINE.test(strippedPunct)) return null;
  if (METADATA_LABEL_PREFIX.test(line)) return null;
  if (/^(?:[*†‡•\-–—([\]]|https?:\/\/|www\.|[^@\s]+@[^@\s]+\.[^@\s]+)/i.test(line)) return null;
  if (/^(?:invoice|facture|rechnung|credit\s*note)\s+[A-Z0-9/_-]*\d/i.test(line)) return null;
  if (/\b(?:page|seite)\s+(?:\d|von\b)/i.test(line)) return null;
  if (/^\d{4,6}\s+\p{L}/u.test(line)) return null;
  if (
    /^\d{1,4}\s+(?:rue|avenue|ave\.?|boulevard|blvd\.?|street|st\.?|road|rd\.?|lane|ln\.?)\b/i.test(
      line,
    )
  ) {
    return null;
  }
  if (/^[\d\s/.,£€$¥+-]+$/.test(line)) return null;
  if (extractDatesFromLine(line).length > 0 && line.length < 40) return null;
  if (!/[a-zA-Z]{2,}/.test(line)) return null;
  // Skip multi-column table header lines (`Description Quantity Unit Price ...`).
  if ((line.match(TABLE_HEADER_WORDS_RE)?.length ?? 0) >= 3) return null;
  // Skip full-sentence slogans/footnotes ending in `.` unless it is a company legal suffix.
  if (line.endsWith(".") && !LEGAL_ENTITY_SUFFIX_RE.test(line)) return null;
  return line;
}

function extractExplicitSeller(lines: readonly string[]): string | undefined {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";

    const soldBy = /\b(?:sold\s+by|issued\s+by|titulaire\s+du\s+compte)\s*:?\s+(.{2,70})$/i.exec(
      line,
    );
    if (soldBy?.[1]) {
      const rawName = soldBy[1].trim();
      const cleaned = LEGAL_ENTITY_SUFFIX_RE.test(rawName)
        ? rawName
        : rawName.replace(/\.$/, "").trim();
      if (isPlausibleSupplierLine(cleaned) || LEGAL_ENTITY_SUFFIX_RE.test(cleaned)) {
        return cleaned;
      }
    }

    if (/^(?:service\s+provider|supplier|vendor|seller|verk[aä]ufer)\s*:?$/i.test(line)) {
      for (let j = i + 1; j <= Math.min(i + 5, lines.length - 1); j++) {
        const next = lines[j] ?? "";
        if (BUYER_SECTION_START_RE.test(next)) break;
        const nameMatch = /^name\s*:\s*(.{2,70})$/i.exec(next);
        if (nameMatch?.[1]) {
          const cleaned = isPlausibleSupplierLine(nameMatch[1]);
          if (cleaned) return cleaned;
        }
        const candidate = isPlausibleSupplierLine(next);
        if (candidate && !/^(?:nummer|number|globale\s+nummer|gln|id)\s*:/i.test(candidate)) {
          return candidate;
        }
      }
    }
  }
  return undefined;
}

function extractSupplierFromText(lines: readonly string[]): string | undefined {
  const explicitSeller = extractExplicitSeller(lines);
  if (explicitSeller) return explicitSeller;

  // Prefer a line carrying a legal entity suffix (Ltd, Inc., GmbH, B.V., AG, SAS, etc.)
  // outside explicit buyer/shipping blocks, before falling back to the first clean header line.
  let inBuyerBlock = false;
  let buyerLinesRemaining = 0;
  let firstFallback: string | undefined;

  for (let i = 0; i < Math.min(lines.length, 25); i++) {
    const raw = lines[i] ?? "";
    if (BUYER_SECTION_START_RE.test(raw)) {
      inBuyerBlock = true;
      buyerLinesRemaining = 5;
      continue;
    }
    if (inBuyerBlock) {
      buyerLinesRemaining -= 1;
      if (buyerLinesRemaining <= 0) inBuyerBlock = false;
      continue;
    }

    const candidate = isPlausibleSupplierLine(raw);
    if (!candidate) continue;
    if (LEGAL_ENTITY_SUFFIX_RE.test(candidate)) return candidate;
    if (!firstFallback && i < 12) firstFallback = candidate;
  }

  return firstFallback;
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
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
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
