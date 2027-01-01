import { createHash } from "node:crypto";
import {
  createMoney,
  type Currency,
  currencyDecimals,
  isCurrency,
  type Money,
  parseMoney,
} from "@ambial/core/money";
import { CsvError, parse } from "csv-parse/sync";
import { t } from "@/i18n/server";
import { isKnownIso4217Currency } from "../../../lib/currencies";
import type {
  CsvColumnMapping,
  CsvDateFormat,
  CsvDelimiter,
  CsvDetectedDelimiter,
  CsvHeaderInspection,
  CsvNumberFormat,
} from "../../../lib/statement-import";
import type { StatementRow } from "../statement-row";

const revolutHeaders = [
  "Date completed (UTC)",
  "ID",
  "Type",
  "State",
  "Description",
  "Reference",
  "Account",
  "Payment currency",
  "Total amount",
  "Amount",
  "Orig currency",
  "Orig amount",
  "Fee",
  "Fee currency",
  "Balance",
  "Exchange rate",
] as const;

const CANDIDATE_DELIMITERS: readonly CsvDetectedDelimiter[] = [",", ";", "\t"];
const VALID_DELIMITERS = new Set<string>(["auto", ",", ";", "\t"]);
const VALID_NUMBER_FORMATS = new Set<string>(["auto", "dot", "comma"]);

const UNAMBIGUOUS_CURRENCY_COLUMN_PATTERNS = [
  /^currency$/i,
  /^ccy$/i,
  /^währung$/i,
  /^waehrung$/i,
  /^devise$/i,
  /^muntsoort$/i,
];

// "Valuta" means currency in Dutch/Nordic exports but value date in German bank exports.
// Only treat it as a currency column when its non-empty cells look like 3-letter currency codes.
const AMBIGUOUS_VALUTA_HEADER = /^valuta$/i;

function assertValidDelimiter(delimiter: CsvDelimiter | undefined): CsvDelimiter {
  if (delimiter === undefined) return "auto";
  if (typeof delimiter !== "string" || !VALID_DELIMITERS.has(delimiter)) {
    throw new Error(t("server.genericCsvDelimiterInvalid"));
  }
  return delimiter;
}

function assertValidNumberFormat(format: CsvNumberFormat | undefined): CsvNumberFormat {
  if (format === undefined) return "auto";
  if (typeof format !== "string" || !VALID_NUMBER_FORMATS.has(format)) {
    throw new Error(t("server.genericCsvNumberFormatInvalid"));
  }
  return format;
}

export function detectCsvDelimiter(input: string): CsvDetectedDelimiter {
  let best: CsvDetectedDelimiter = ",";
  let bestCols = 0;

  for (const candidate of CANDIDATE_DELIMITERS) {
    try {
      const sample = parse(input, {
        bom: true,
        delimiter: candidate,
        skip_empty_lines: true,
        relax_column_count: false,
        to: 15,
      }) as string[][];
      const cols = sample[0]?.length ?? 0;
      if (cols >= 2 && cols > bestCols) {
        bestCols = cols;
        best = candidate;
      }
    } catch {
      // Candidate produced inconsistent column counts or parse errors; try next delimiter.
    }
  }
  return best;
}

function resolveDelimiter(input: string, requested?: CsvDelimiter): CsvDetectedDelimiter {
  const valid = assertValidDelimiter(requested);
  return valid === "auto" ? detectCsvDelimiter(input) : valid;
}

function parseRawRows(input: string, delimiter: CsvDetectedDelimiter): string[][] {
  try {
    return parse(input, {
      bom: true,
      delimiter,
      skip_empty_lines: true,
      relax_column_count: false,
    }) as string[][];
  } catch (error) {
    if (error instanceof CsvError) {
      const line = typeof error.lines === "number" ? error.lines : String(error.lines ?? "");
      throw new Error(t("server.genericCsvMalformed", { line }));
    }
    throw error;
  }
}

function matchHeader(headers: string[], patterns: RegExp[]): string | undefined {
  for (const pattern of patterns) {
    const found = headers.find((header) => pattern.test(header.trim()));
    if (found) return found;
  }
  return undefined;
}

// Non-currency 3-letter qualifiers commonly found in parentheses in bank CSV headers.
const NON_CURRENCY_PARENTHESIZED = new Set([
  "UTC",
  "GMT",
  "BST",
  "CET",
  "EST",
  "EDT",
  "PST",
  "PDT",
  "NET",
  "VAT",
  "TAX",
  "INC",
  "EXC",
  "POS",
  "NEG",
  "REF",
  "NUM",
  "QTY",
  "AVG",
  "MIN",
  "MAX",
  "FEE",
  "SUM",
  "AMT",
  "BAL",
  "DAY",
  "MON",
  "TUE",
  "WED",
  "THU",
  "FRI",
  "SAT",
  "SUN",
]);

// Common lowercase English words that collide with ISO 4217 codes (still matched when UPPERCASE or parenthesised).
const LOWERCASE_ENGLISH_COLLISIONS = new Set([
  "ALL",
  "BOB",
  "CUP",
  "GEL",
  "MAD",
  "MOP",
  "PEN",
  "TOP",
  "TRY",
]);

// Special/fund ISO 4217 header codes recognised in CSV headers in addition to active circulating codes.
const EXTRA_HEADER_ISO_CODES = new Set([
  "BOV",
  "CHE",
  "CHW",
  "COU",
  "MXV",
  "USN",
  "UYI",
  "UYW",
  "XBA",
  "XBB",
  "XBC",
  "XBD",
  "XPD",
  "XPT",
  "XSU",
  "XTS",
  "XUA",
  "XXX",
]);

function isIsoCurrencyCode(code: string): boolean {
  const upper = code.trim().toUpperCase();
  return isKnownIso4217Currency(upper) || EXTRA_HEADER_ISO_CODES.has(upper);
}

function normalizeCurrencySymbol(ch: string): string {
  if (ch === "￥") return "¥";
  if (ch === "＄") return "$";
  if (ch === "￡") return "£";
  return ch;
}

const SYMBOL_ALLOWED_CURRENCIES: Readonly<Record<string, ReadonlySet<Currency>>> = {
  "£": new Set<Currency>(["GBP"]),
  "€": new Set<Currency>(["EUR"]),
  "¥": new Set<Currency>(["JPY", "CNY"]),
  $: new Set<Currency>([
    "USD",
    "CAD",
    "AUD",
    "NZD",
    "SGD",
    "HKD",
    "MXN",
    "BRL",
    "CLP",
    "COP",
    "ARS",
    "TWD",
  ]),
  "₹": new Set<Currency>(["INR"]),
  "₩": new Set<Currency>(["KRW"]),
  "₺": new Set<Currency>(["TRY"]),
  "₪": new Set<Currency>(["ILS"]),
  "₱": new Set<Currency>(["PHP"]),
  "฿": new Set<Currency>(["THB"]),
};

const UNAMBIGUOUS_SYMBOL_CURRENCY: Readonly<Record<string, Currency>> = {
  "£": "GBP",
  "€": "EUR",
  "₹": "INR",
  "₩": "KRW",
  "₺": "TRY",
  "₪": "ILS",
  "₱": "PHP",
  "฿": "THB",
};

const DIRECTION_INDICATOR_HEADER_PATTERNS = [
  /^af\s*\/?\s*bij$/i,
  /^bij\s*\/?\s*af$/i,
  /^debit\s*\/?\s*credit$/i,
  /^credit\s*\/?\s*debit$/i,
  /^d\s*\/\s*c$/i,
  /^c\s*\/\s*d$/i,
  /^dr\s*\/\s*cr$/i,
  /^cr\s*\/\s*dr$/i,
  /^soll\s*\/?\s*haben$/i,
  /^haben\s*\/?\s*soll$/i,
  /^(?:credit|debit)[\s_-]*(?:indicator|flag|sign|direction)$/i,
  /^(?:transaction\s+)?direction$/i,
];

const DEBIT_INDICATOR_VALUES = new Set([
  "af",
  "debit",
  "debet",
  "db",
  "dr",
  "d",
  "soll",
  "s",
  "out",
  "-",
]);
const CREDIT_INDICATOR_VALUES = new Set(["bij", "credit", "cr", "c", "haben", "h", "in", "+"]);

function classifyDirectionToken(raw: string): "debit" | "credit" | null {
  const token = raw.trim().toLowerCase();
  if (!token) return null;
  if (DEBIT_INDICATOR_VALUES.has(token)) return "debit";
  if (CREDIT_INDICATOR_VALUES.has(token)) return "credit";
  return null;
}

function findDirectionIndicatorColumn(
  headers: string[],
  rows: string[][],
  excludedIndices: ReadonlySet<number>,
): number {
  for (let i = 0; i < headers.length; i += 1) {
    if (excludedIndices.has(i)) continue;
    const header = (headers[i] ?? "").trim();
    if (!DIRECTION_INDICATOR_HEADER_PATTERNS.some((pattern) => pattern.test(header))) continue;
    let sawIndicator = false;
    for (const row of rows) {
      const val = (row[i] ?? "").trim();
      if (!val) continue;
      if (classifyDirectionToken(val) !== null) {
        sawIndicator = true;
        break;
      }
    }
    if (sawIndicator) return i;
  }
  return -1;
}

const OPTIONAL_STRICT_TIME =
  /^(?:[ T](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,6})?)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?$/;

const STRICT_MONTH_NAMES: Readonly<Record<string, string>> = {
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
};

function parseStrictValutaDate(
  raw: string,
  format: "iso" | "eu-dot" | "uk" | "us" | "named",
): string | null {
  const value = raw.trim();
  if (!value) return null;
  if (format === "iso") {
    const m = /^(\d{4})([/-])(\d{1,2})\2(\d{1,2})(.*)$/.exec(value);
    if (!m || !OPTIONAL_STRICT_TIME.test(m[5] ?? "")) return null;
    return validCalendarDate(Number(m[1]), Number(m[3]), Number(m[4]));
  }
  if (format === "eu-dot") {
    const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})(.*)$/.exec(value);
    if (!m || !OPTIONAL_STRICT_TIME.test(m[4] ?? "")) return null;
    return validCalendarDate(Number(m[3]), Number(m[2]), Number(m[1]));
  }
  if (format === "uk" || format === "us") {
    const m = /^(\d{1,2})([/-])(\d{1,2})\2(\d{4})(.*)$/.exec(value);
    if (!m || !OPTIONAL_STRICT_TIME.test(m[5] ?? "")) return null;
    const first = Number(m[1]);
    const second = Number(m[3]);
    const year = Number(m[4]);
    return format === "uk"
      ? validCalendarDate(year, second, first)
      : validCalendarDate(year, first, second);
  }
  const named = /^(\d{1,2})([\s-]+)([A-Za-z]+)\2(\d{4})$/.exec(value);
  if (!named?.[3]) return null;
  const month = STRICT_MONTH_NAMES[named[3].toLowerCase()];
  if (!month) return null;
  return validCalendarDate(Number(named[4]), Number(month), Number(named[1]));
}

function headerCurrencySymbols(header: string): string[] {
  const found: string[] = [];
  for (const match of header.matchAll(/\p{Sc}/gu)) {
    const sym = normalizeCurrencySymbol(match[0]);
    if (!found.includes(sym)) {
      found.push(sym);
    }
  }
  return found;
}

function headerCurrencyCodes(header: string): string[] {
  const found: string[] = [];
  // 1. Explicit parenthesised 3-letter codes, e.g. "Amount (CLF)", "Amount (XAU)", "Amount ( USD )".
  for (const match of header.matchAll(/\(\s*([A-Za-z]{3})\s*\)/g)) {
    const code = (match[1] ?? "").toUpperCase();
    if (code && !NON_CURRENCY_PARENTHESIZED.has(code) && !found.includes(code)) {
      found.push(code);
    }
  }
  // 2. Standalone 3-letter ISO currency tokens anywhere in the header (including inside multi-word
  //    parenthesised qualifiers such as "Amount (USD net)" or "Amount (in JPY)").
  for (const match of header.matchAll(/\b([A-Za-z]{3})\b/g)) {
    const raw = match[1] ?? "";
    const upper = raw.toUpperCase();
    if (!isIsoCurrencyCode(upper)) continue;
    if (LOWERCASE_ENGLISH_COLLISIONS.has(upper) && raw !== upper) continue;
    if (!found.includes(upper)) found.push(upper);
  }
  return found;
}

function looksLikeDateColumnValues(rows: string[][], colIdx: number): boolean {
  const values: string[] = [];
  for (const row of rows) {
    const value = (row[colIdx] ?? "").trim();
    if (value) values.push(value);
  }
  if (values.length === 0) return false;
  // Require every non-empty value to parse under ONE strict calendar date format (with only a
  // valid optional wall-clock time suffix) so mixed formats or currency-suffixed dates like
  // "2026-03-01 EUR" are never silently discarded as harmless value dates.
  const formats: ReadonlyArray<"iso" | "eu-dot" | "uk" | "us" | "named"> = [
    "iso",
    "eu-dot",
    "uk",
    "us",
    "named",
  ];
  return formats.some((fmt) => values.every((value) => parseStrictValutaDate(value, fmt) !== null));
}

function currencyColumnIndices(
  headers: string[],
  rows: string[][],
  dateColumnIndex = -1,
): number[] {
  const indices: number[] = [];
  for (let i = 0; i < headers.length; i += 1) {
    const trimmed = (headers[i] ?? "").trim();
    if (UNAMBIGUOUS_CURRENCY_COLUMN_PATTERNS.some((pattern) => pattern.test(trimmed))) {
      indices.push(i);
    } else if (
      i !== dateColumnIndex &&
      AMBIGUOUS_VALUTA_HEADER.test(trimmed) &&
      !looksLikeDateColumnValues(rows, i)
    ) {
      indices.push(i);
    }
  }
  return indices;
}

function detectCurrencySuggestion(
  headers: string[],
  rows: string[][],
  dateColumnIndex = -1,
  monetaryColumnIndices: readonly number[] = [],
): { currency?: Currency; currencyColumn?: string; currencyAmbiguous?: boolean } {
  // Restrict header currency evidence strictly to the selected monetary columns so unmapped
  // conversion columns (e.g. "Converted amount (CAD)") never dictate the transaction currency.
  const monetaryHeaders = monetaryColumnIndices
    .map((idx) => headers[idx] ?? "")
    .filter((header) => header.length > 0);
  const headerCurrencies = new Set<string>();
  const headerSymbols = new Set<string>();
  for (const header of monetaryHeaders) {
    for (const code of headerCurrencyCodes(header)) {
      headerCurrencies.add(code);
    }
    for (const sym of headerCurrencySymbols(header)) {
      headerSymbols.add(sym);
    }
  }

  const cellSymbols = new Set<string>();
  let sawMalformedSymbol = false;
  for (const row of rows) {
    for (const idx of monetaryColumnIndices) {
      const raw = (row[idx] ?? "").trim();
      if (!raw) continue;
      const stripped = stripMoneyDecorators(raw);
      if (!stripped) {
        if (/\p{Sc}/u.test(raw)) sawMalformedSymbol = true;
        continue;
      }
      if (stripped.symbol) cellSymbols.add(stripped.symbol);
    }
  }

  const allSymbols = new Set<string>([...headerSymbols, ...cellSymbols]);
  const symbolCompatibleWith = (sym: string, currency: Currency): boolean =>
    Boolean(SYMBOL_ALLOWED_CURRENCIES[sym]?.has(currency));

  if (sawMalformedSymbol) return { currencyAmbiguous: true };
  if (headerCurrencies.size > 1) return { currencyAmbiguous: true };

  const currencyCols = currencyColumnIndices(headers, rows, dateColumnIndex);
  if (currencyCols.length > 0) {
    const found = new Set<string>();
    for (const row of rows) {
      for (const idx of currencyCols) {
        const value = row[idx]?.trim().toUpperCase();
        if (value) found.add(value);
      }
    }
    if (found.size === 1) {
      const only = [...found][0];
      if (!only || !isCurrency(only)) return { currencyAmbiguous: true };
      for (const headerCode of headerCurrencies) {
        if (headerCode !== only) return { currencyAmbiguous: true };
      }
      for (const sym of allSymbols) {
        if (!symbolCompatibleWith(sym, only)) return { currencyAmbiguous: true };
      }
      return { currency: only };
    }
    if (found.size > 1) {
      // Suggest per-row currencyColumn only when there is a single unambiguous currency header,
      // every sampled currency is supported, and no monetary header or cell symbol contradicts it.
      const supportedCodes = [...found].filter((code): code is Currency => isCurrency(code));
      const firstCol = currencyCols[0];
      if (
        currencyCols.length !== 1 ||
        firstCol === undefined ||
        supportedCodes.length !== found.size
      ) {
        return { currencyAmbiguous: true };
      }
      for (const code of supportedCodes) {
        for (const headerCode of headerCurrencies) {
          if (headerCode !== code) return { currencyAmbiguous: true };
        }
        for (const sym of headerSymbols) {
          if (!symbolCompatibleWith(sym, code)) return { currencyAmbiguous: true };
        }
      }
      for (const row of rows) {
        const rowCode = (row[firstCol] ?? "").trim().toUpperCase();
        if (!isCurrency(rowCode)) return { currencyAmbiguous: true };
        for (const idx of monetaryColumnIndices) {
          const raw = (row[idx] ?? "").trim();
          if (!raw) continue;
          const stripped = stripMoneyDecorators(raw);
          if (stripped?.symbol && !symbolCompatibleWith(stripped.symbol, rowCode)) {
            return { currencyAmbiguous: true };
          }
        }
      }
      const colName = headers[firstCol];
      return colName ? { currencyColumn: colName } : { currencyAmbiguous: true };
    }
  }

  if (headerCurrencies.size === 1) {
    const only = [...headerCurrencies][0];
    if (!only || !isCurrency(only)) return { currencyAmbiguous: true };
    for (const sym of allSymbols) {
      if (!symbolCompatibleWith(sym, only)) return { currencyAmbiguous: true };
    }
    return { currency: only };
  }
  if (allSymbols.size > 1) return { currencyAmbiguous: true };
  if (allSymbols.size === 1) {
    const onlySymbol = [...allSymbols][0];
    const unambiguous = onlySymbol ? UNAMBIGUOUS_SYMBOL_CURRENCY[onlySymbol] : undefined;
    return unambiguous ? { currency: unambiguous } : { currencyAmbiguous: true };
  }
  return { currency: "GBP" };
}

function stripMoneyDecorators(
  raw: string,
): { core: string; negative: boolean; symbol: string | null } | null {
  let value = raw.trim();
  if (!value) return null;
  let negative = false;
  let hasParens = false;
  if (value.startsWith("(") && value.endsWith(")")) {
    hasParens = true;
    negative = true;
    value = value.slice(1, -1).trim();
  }
  const foundSymbols = new Set<string>();
  const stripEdgeSymbols = (input: string): string => {
    const leading = /^[\p{Sc}\s]+/u.exec(input)?.[0] ?? "";
    for (const match of leading.matchAll(/\p{Sc}/gu)) {
      foundSymbols.add(normalizeCurrencySymbol(match[0]));
    }
    const withoutLeading = input.slice(leading.length);
    const trailing = /[\p{Sc}\s]+$/u.exec(withoutLeading)?.[0] ?? "";
    for (const match of trailing.matchAll(/\p{Sc}/gu)) {
      foundSymbols.add(normalizeCurrencySymbol(match[0]));
    }
    return withoutLeading.slice(0, withoutLeading.length - trailing.length);
  };
  value = stripEdgeSymbols(value);
  let hasLeadingSign = false;
  if (value.startsWith("+")) {
    if (hasParens) return null;
    hasLeadingSign = true;
    value = value.slice(1).trim();
  } else if (value.startsWith("-")) {
    if (hasParens) return null;
    hasLeadingSign = true;
    negative = true;
    value = value.slice(1).trim();
  }
  if (value.endsWith("-")) {
    if (hasParens || hasLeadingSign) return null;
    negative = true;
    value = value.slice(0, -1).trim();
  } else if (value.endsWith("+")) {
    if (hasParens || hasLeadingSign) return null;
    value = value.slice(0, -1).trim();
  }
  // Strip currency symbol if placed between sign and digits (e.g. "-£48.50" or "-€ 1.234,56").
  value = stripEdgeSymbols(value);
  if (!value || foundSymbols.size > 1) return null;
  return { core: value, negative, symbol: [...foundSymbols][0] ?? null };
}

type NumberFormatEvidence = "dot" | "comma" | "ambiguous-3" | "none";

function classifyNumericCore(core: string): NumberFormatEvidence {
  const hasDot = core.includes(".");
  const hasComma = core.includes(",");
  if (hasDot && hasComma) {
    if (/^\d{1,3}(?:,\d{3})+\.\d+$/.test(core)) return "dot";
    if (/^\d{1,3}(?:\.\d{3})+,\d+$/.test(core)) return "comma";
    return "none";
  }
  if (hasComma) {
    if (/^\d{1,3}(?:,\d{3}){2,}$/.test(core)) return "dot";
    const match = /^(\d+|\d{1,3}(?:[ \u00A0\u202F']\d{3})+),(\d+)$/.exec(core);
    if (!match) return "none";
    const whole = match[1] ?? "";
    const frac = match[2] ?? "";
    if (/[ \u00A0\u202F']/.test(whole)) return "comma";
    if (frac.length !== 3) return "comma";
    if (whole === "0" || whole.length > 3) return "comma";
    // Single separator with 1..3 leading digits and 3 trailing digits (e.g. "12,345") is
    // genuinely ambiguous between thousands comma and 3-decimal comma.
    return "ambiguous-3";
  }
  if (hasDot) {
    if (/^\d{1,3}(?:\.\d{3}){2,}$/.test(core)) return "comma";
    const match = /^(\d+|\d{1,3}(?:[ \u00A0\u202F']\d{3})+)\.(\d+)$/.exec(core);
    if (!match) return "none";
    const whole = match[1] ?? "";
    const frac = match[2] ?? "";
    if (/[ \u00A0\u202F']/.test(whole)) return "dot";
    if (frac.length !== 3) return "dot";
    if (whole === "0" || whole.length > 3) return "dot";
    // Single separator with 1..3 leading digits and 3 trailing digits (e.g. "12.345") is
    // genuinely ambiguous between 3-decimal dot and thousands dot.
    return "ambiguous-3";
  }
  return "none";
}

function resolveNumberFormat(
  samples: Array<{ raw: string; currency: Currency }>,
  requested: CsvNumberFormat,
): "dot" | "comma" {
  if (requested === "dot" || requested === "comma") return requested;
  let sawDot = false;
  let sawComma = false;
  let sawAmbiguous3 = false;
  let sawThreeDecimalAmbiguous3 = false;
  for (const sample of samples) {
    const stripped = stripMoneyDecorators(sample.raw);
    if (!stripped) continue;
    const evidence = classifyNumericCore(stripped.core);
    if (evidence === "dot") sawDot = true;
    else if (evidence === "comma") sawComma = true;
    else if (evidence === "ambiguous-3") {
      sawAmbiguous3 = true;
      if (currencyDecimals(sample.currency) === 3) {
        sawThreeDecimalAmbiguous3 = true;
      }
    }
  }
  if (sawDot && sawComma) {
    throw new Error(t("server.genericCsvNumberFormatMixed"));
  }
  // A 3-decimal currency (e.g. KWD 12.345) is always ambiguous in auto mode even if another
  // currency row in the same file used decimal commas or dots, preventing 1,000x inflation.
  if (sawThreeDecimalAmbiguous3) {
    throw new Error(t("server.genericCsvNumberFormatAmbiguous"));
  }
  if (sawComma) return "comma";
  if (sawDot) return "dot";
  if (sawAmbiguous3) {
    throw new Error(t("server.genericCsvNumberFormatAmbiguous"));
  }
  return "dot";
}

export function inspectBankCsv(input: string, delimiter?: CsvDelimiter): CsvHeaderInspection {
  const detectedDelimiter = resolveDelimiter(input, delimiter);
  const rows = parseRawRows(input, detectedDelimiter);
  const headerRow = rows[0];
  if (!headerRow || headerRow.length < 2) {
    throw new Error(t("server.genericCsvHeaderMissing"));
  }
  const headers = headerRow.map((h) => h.trim());
  const nonEmptyHeaders = headers.filter((h) => h.length > 0);
  if (nonEmptyHeaders.length < 2) {
    throw new Error(t("server.genericCsvHeaderMissing"));
  }
  const isRevolut =
    detectedDelimiter === "," && revolutHeaders.every((name) => headers.includes(name));
  const sampleRows = rows.slice(1, 5);

  const dateColumn = matchHeader(headers, [
    /^date completed/i,
    /^transaction date$/i,
    /^completed date$/i,
    /^date$/i,
    /^buchungstag$/i,
    /^valutadatum$/i,
    /^boekdatum$/i,
    /^datum$/i,
    /^date d'op[eé]ration$/i,
    /date|datum/i,
  ]);
  const descriptionColumn = matchHeader(headers, [
    /^counter ?party$/i,
    /^transaction description$/i,
    /^description$/i,
    /^merchant$/i,
    /^name$/i,
    /^memo$/i,
    /^details$/i,
    /^payee$/i,
    /^verwendungszweck$/i,
    /^beg[uü]nstigter/i,
    /^omschrijving$/i,
    /^naam\s*\/\s*omschrijving$/i,
    /^libell[eé]$/i,
    /^tegenpartij$/i,
    /description|payee|merchant|narrative|omschrijving|verwendungszweck|libell[eé]/i,
  ]);
  const referenceColumn = matchHeader(headers, [
    /^payment reference$/i,
    /^reference$/i,
    /^referenz$/i,
    /^referentie$/i,
    /^r[eé]f[eé]rence$/i,
    /ref/i,
  ]);
  const debitColumn = matchHeader(headers, [
    /^money out/i,
    /^paid out/i,
    /^debit/i,
    /^d[eé]bit/i,
    /^outflow/i,
    /^withdrawal/i,
    /^soll$/i,
    /^af$/i,
  ]);
  const creditColumn = matchHeader(headers, [
    /^money in/i,
    /^paid in/i,
    /^credit/i,
    /^cr[eé]dit/i,
    /^inflow/i,
    /^deposit/i,
    /^haben$/i,
    /^bij$/i,
  ]);
  // Never let a split debit/credit header (e.g. "Debit Amount (€)") shadow split mode by
  // matching as a signed amount column.
  const nonSplitHeaders =
    debitColumn && creditColumn
      ? headers.filter((header) => header !== debitColumn && header !== creditColumn)
      : headers;
  const amountColumn = matchHeader(nonSplitHeaders, [
    /^amount\s*\([A-Z]{3}\)$/i,
    /^total amount$/i,
    /^amount$/i,
    /^value$/i,
    /^betrag/i,
    /^bedrag/i,
    /^montant/i,
    /amount|betrag|bedrag|montant/i,
  ]);
  const balanceColumn = matchHeader(headers, [
    /^balance\s*\([A-Z]{3}\)$/i,
    /^running balance$/i,
    /^balance$/i,
    /^saldo/i,
    /^solde/i,
    /^eindsaldo/i,
    /balance|saldo|solde/i,
  ]);

  const dataRows = rows.slice(1);
  const useSplit = Boolean(debitColumn && creditColumn && !amountColumn);
  const dateColIdx = dateColumn ? headers.indexOf(dateColumn) : -1;
  const descColIdx = descriptionColumn ? headers.indexOf(descriptionColumn) : -1;
  const refColIdx = referenceColumn ? headers.indexOf(referenceColumn) : -1;
  const balColIdx = balanceColumn ? headers.indexOf(balanceColumn) : -1;
  const amountColIdx = !useSplit && amountColumn ? headers.indexOf(amountColumn) : -1;
  const excludedForDirection = new Set(
    [dateColIdx, descColIdx, refColIdx, balColIdx, amountColIdx].filter((idx) => idx >= 0),
  );
  // If a signed-amount file carries a separate debit/credit direction indicator column (e.g.
  // Dutch "Af Bij" or "Debit/Credit"), withhold auto-mapping amountColumn so unsigned debits
  // are never previewed as positive credits.
  const directionColIdx = !useSplit
    ? findDirectionIndicatorColumn(headers, dataRows, excludedForDirection)
    : -1;
  const hasBlockingDirectionColumn = (() => {
    if (directionColIdx < 0 || amountColIdx < 0) return false;
    let sawNegative = false;
    for (const row of dataRows) {
      const rawAmt = (row[amountColIdx] ?? "").trim();
      if (!rawAmt) continue;
      const stripped = stripMoneyDecorators(rawAmt);
      if (stripped?.negative) sawNegative = true;
      const dir = classifyDirectionToken(row[directionColIdx] ?? "");
      if (dir === "debit" && stripped && !stripped.negative) return true;
    }
    return !sawNegative;
  })();
  const effectiveAmountColumn = hasBlockingDirectionColumn ? undefined : amountColumn;
  const monetaryColumnIndices = [
    ...(useSplit ? [debitColumn, creditColumn] : [effectiveAmountColumn]),
    balanceColumn,
  ]
    .filter((name): name is string => Boolean(name))
    .map((name) => headers.indexOf(name))
    .filter((idx) => idx >= 0);
  const currencySuggestion = detectCurrencySuggestion(
    headers,
    dataRows,
    dateColIdx,
    monetaryColumnIndices,
  );
  const sampleDates =
    dateColIdx >= 0 ? sampleRows.map((row) => (row[dateColIdx] ?? "").trim()).filter(Boolean) : [];
  const allEuDotDates =
    sampleDates.length > 0 &&
    sampleDates.every((value) => parseStrictValutaDate(value, "eu-dot") !== null);

  const suggested: Partial<CsvColumnMapping> = {
    ...(currencySuggestion.currency ? { currency: currencySuggestion.currency } : {}),
    ...(currencySuggestion.currencyColumn
      ? { currencyColumn: currencySuggestion.currencyColumn }
      : {}),
    delimiter: delimiter && delimiter !== "auto" ? delimiter : "auto",
    // Keep automatic full-file number format detection unless the user overrides it explicitly,
    // so a 4-row sample never locks in the wrong format for rows further down the file.
    numberFormat: "auto",
    dateFormat: allEuDotDates ? "eu-dot" : "auto",
    ...(dateColumn ? { dateColumn } : {}),
    ...(descriptionColumn ? { descriptionColumn } : {}),
    ...(referenceColumn && referenceColumn !== descriptionColumn ? { referenceColumn } : {}),
    amountMode: useSplit ? "split" : "signed",
    ...(useSplit
      ? { debitColumn, creditColumn }
      : effectiveAmountColumn
        ? { amountColumn: effectiveAmountColumn }
        : !hasBlockingDirectionColumn && debitColumn && creditColumn
          ? { amountMode: "split", debitColumn, creditColumn }
          : {}),
    ...(balanceColumn ? { balanceColumn } : {}),
  };

  return {
    isRevolut,
    headers,
    sampleRows,
    detectedDelimiter,
    suggested,
    ...(currencySuggestion.currencyAmbiguous ? { currencyAmbiguous: true } : {}),
  };
}

function validCalendarDate(year: number, month: number, day: number): string | null {
  if (year < 1970 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const iso = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const date = new Date(`${iso}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === iso ? iso : null;
}

function resolveSlashFormat(rawValues: string[], format: CsvDateFormat): "uk" | "us" {
  if (format === "uk" || format === "us") return format;
  let sawUkOnly = false;
  let sawUsOnly = false;
  for (const raw of rawValues) {
    const match = raw.trim().match(/^(\d{1,2})([/-])(\d{1,2})\2(\d{4})(.*)$/);
    if (!match || !OPTIONAL_STRICT_TIME.test(match[5] ?? "")) continue;
    const first = Number(match[1]);
    const second = Number(match[3]);
    if (first > 12) sawUkOnly = true;
    if (second > 12) sawUsOnly = true;
  }
  if (sawUsOnly && !sawUkOnly) return "us";
  return "uk";
}

function parseDateValue(
  raw: string,
  format: CsvDateFormat,
  resolvedSlash: "uk" | "us",
): string | null {
  const value = raw.trim();
  if (!value) return null;

  // Unambiguous ISO dates (YYYY-MM-DD / YYYY/MM/DD with matching separator and strict time suffix)
  // are always accepted regardless of dateFormat.
  const isoDate = parseStrictValutaDate(value, "iso");
  if (isoDate) return isoDate;
  if (format === "iso") return null;

  // European dot dates: DD.MM.YYYY (e.g. "14.04.2026" or "14.04.2026 09:15:00")
  if (format !== "us") {
    const dotDate = parseStrictValutaDate(value, "eu-dot");
    if (dotDate) return dotDate;
  }
  if (format === "eu-dot") return null;

  // Named month: e.g. "14 Apr 2026" or "14-April-2026"
  const namedDate = parseStrictValutaDate(value, "named");
  if (namedDate) return namedDate;

  // DD/MM/YYYY or MM/DD/YYYY (matching / or - separator and strict time suffix)
  return parseStrictValutaDate(value, resolvedSlash);
}

/**
 * Strips currency symbols, spaces, thousands separators, and accounting parentheses / trailing minus
 * before delegating to `@ambial/core/money`'s exact integer `parseMoney`.
 */
function cleanMoneyString(raw: string, format: "dot" | "comma", currency: Currency): string | null {
  const stripped = stripMoneyDecorators(raw);
  if (!stripped) return null;
  const { core, negative, symbol } = stripped;
  if (symbol && !SYMBOL_ALLOWED_CURRENCIES[symbol]?.has(currency)) {
    return null;
  }
  let normalized: string | null = null;

  if (format === "dot") {
    if (/^\d+(?:\.\d+)?$/.test(core)) {
      normalized = core;
    } else if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(core)) {
      normalized = core.replaceAll(",", "");
    } else if (/^\d{1,3}(?:[ \u00A0\u202F']\d{3})+(?:\.\d+)?$/.test(core)) {
      normalized = core.replace(/[ \u00A0\u202F']/g, "");
    }
  } else {
    if (/^\d+(?:,\d+)?$/.test(core)) {
      normalized = core.replace(",", ".");
    } else if (/^\d{1,3}(?:\.\d{3})+(?:,\d+)?$/.test(core)) {
      normalized = core.replaceAll(".", "").replace(",", ".");
    } else if (/^\d{1,3}(?:[ \u00A0\u202F']\d{3})+(?:,\d+)?$/.test(core)) {
      normalized = core.replace(/[ \u00A0\u202F']/g, "").replace(",", ".");
    }
  }

  if (!normalized) return null;
  return negative ? `-${normalized}` : normalized;
}

function parseExactMoney(raw: string, currency: Currency, format: "dot" | "comma"): Money | null {
  const cleaned = cleanMoneyString(raw, format, currency);
  if (!cleaned) return null;
  try {
    return parseMoney(cleaned, currency);
  } catch {
    return null;
  }
}

function checkDirection(rows: StatementRow[], chronological: boolean): boolean {
  const ordered = chronological ? rows : rows.toReversed();
  for (let i = 1; i < ordered.length; i += 1) {
    const prev = ordered[i - 1];
    const curr = ordered[i];
    if (!prev || !curr) continue;
    if (prev.balance.minorUnits + curr.amount.minorUnits !== curr.balance.minorUnits) {
      return false;
    }
  }
  return true;
}

export function readGenericBankCsv(input: string, mapping: CsvColumnMapping): StatementRow[] {
  const accountName = mapping.accountName?.trim();
  if (!accountName || accountName.length > 80) {
    throw new Error(t("server.genericCsvAccountRequired"));
  }
  const hasCurrencyColumn = Boolean(mapping.currencyColumn?.trim());
  if (!hasCurrencyColumn && !isCurrency(mapping.currency)) {
    throw new Error(t("server.genericCsvCurrencyRequired"));
  }
  const resolvedDelimiter = resolveDelimiter(input, mapping.delimiter);
  const requestedNumberFormat = assertValidNumberFormat(mapping.numberFormat);

  const rawRows = parseRawRows(input, resolvedDelimiter);
  const headerRow = rawRows[0];
  if (!headerRow) throw new Error(t("server.genericCsvHeaderMissing"));
  const headers = headerRow.map((h) => h.trim());
  const dataRows = rawRows.slice(1);
  if (!dataRows.length) throw new Error(t("server.statementEmpty"));

  const colIndex = (name?: string): number => {
    if (!name) return -1;
    const idx = headers.indexOf(name);
    if (idx < 0) throw new Error(t("server.genericCsvColumnMissing", { name }));
    if (headers.indexOf(name) !== headers.lastIndexOf(name)) {
      throw new Error(t("server.revolutColumnDuplicate", { name }));
    }
    return idx;
  };

  const dateIdx = colIndex(mapping.dateColumn);
  const descIdx = colIndex(mapping.descriptionColumn);
  const refIdx = mapping.referenceColumn ? colIndex(mapping.referenceColumn) : -1;
  const balanceIdx = mapping.balanceColumn ? colIndex(mapping.balanceColumn) : -1;
  const mappedCurrencyIdx = hasCurrencyColumn ? colIndex(mapping.currencyColumn) : -1;
  const currencyCols = currencyColumnIndices(headers, dataRows, dateIdx);

  let amountIdx = -1;
  let debitIdx = -1;
  let creditIdx = -1;
  if (mapping.amountMode === "signed") {
    amountIdx = colIndex(mapping.amountColumn);
    // Fail closed when an unmapped debit/credit direction column (e.g. "Af Bij") accompanies
    // unsigned or direction-conflicting signed amounts, preventing silent sign reversals.
    const excluded = new Set(
      [dateIdx, descIdx, refIdx, balanceIdx, mappedCurrencyIdx, amountIdx].filter(
        (idx) => idx >= 0,
      ),
    );
    const directionIdx = findDirectionIndicatorColumn(headers, dataRows, excluded);
    if (directionIdx >= 0) {
      let sawNegative = false;
      for (const row of dataRows) {
        const rawAmt = (row[amountIdx] ?? "").trim();
        if (!rawAmt) continue;
        const stripped = stripMoneyDecorators(rawAmt);
        if (stripped?.negative) sawNegative = true;
        const dir = classifyDirectionToken(row[directionIdx] ?? "");
        if (
          (dir === "debit" && stripped && !stripped.negative) ||
          (dir === "credit" && stripped?.negative)
        ) {
          throw new Error(
            t("server.genericCsvDirectionColumnUnsupported", {
              column: headers[directionIdx] ?? "Direction",
            }),
          );
        }
      }
      if (!sawNegative) {
        throw new Error(
          t("server.genericCsvDirectionColumnUnsupported", {
            column: headers[directionIdx] ?? "Direction",
          }),
        );
      }
    }
  } else {
    debitIdx = colIndex(mapping.debitColumn);
    creditIdx = colIndex(mapping.creditColumn);
  }

  // Collect explicit currency codes and currency symbols in mapped numeric column headers.
  const mappedHeaderCurrencyCodes = new Set<string>();
  const mappedHeaderCurrencySymbols = new Set<string>();
  for (const colName of [
    mapping.amountColumn,
    mapping.debitColumn,
    mapping.creditColumn,
    mapping.balanceColumn,
  ]) {
    if (!colName) continue;
    for (const code of headerCurrencyCodes(colName)) {
      mappedHeaderCurrencyCodes.add(code);
    }
    for (const sym of headerCurrencySymbols(colName)) {
      mappedHeaderCurrencySymbols.add(sym);
    }
  }
  const assertCompatibleWithMappedHeaders = (currency: Currency) => {
    if ([...mappedHeaderCurrencyCodes].some((code) => code !== currency)) {
      throw new Error(t("server.genericCsvCurrencyRequired"));
    }
    if (
      [...mappedHeaderCurrencySymbols].some((sym) => !SYMBOL_ALLOWED_CURRENCIES[sym]?.has(currency))
    ) {
      throw new Error(t("server.genericCsvCurrencyRequired"));
    }
  };
  if (!hasCurrencyColumn) {
    if (!isCurrency(mapping.currency)) {
      throw new Error(t("server.genericCsvCurrencyRequired"));
    }
    assertCompatibleWithMappedHeaders(mapping.currency);
  }

  // Resolve per-row currency first so number format detection and money parsing respect exact currency decimals.
  const rowCurrencies: Currency[] = [];
  for (let i = 0; i < dataRows.length; i += 1) {
    const raw = dataRows[i];
    if (!raw) continue;
    const csvLine = i + 2;
    let rowCurrency: Currency;
    if (mappedCurrencyIdx >= 0) {
      const code = (raw[mappedCurrencyIdx] ?? "").trim().toUpperCase();
      if (!code || !isCurrency(code)) {
        throw new Error(
          t("server.genericCsvFieldInvalid", {
            rowNumber: csvLine,
            field: mapping.currencyColumn ?? "Currency",
          }),
        );
      }
      rowCurrency = code;
      assertCompatibleWithMappedHeaders(rowCurrency);
    } else {
      if (!isCurrency(mapping.currency)) {
        throw new Error(t("server.genericCsvCurrencyRequired"));
      }
      rowCurrency = mapping.currency;
    }
    for (const idx of currencyCols) {
      if (idx === mappedCurrencyIdx) continue;
      const otherCurrency = (raw[idx] ?? "").trim().toUpperCase();
      if (otherCurrency && otherCurrency !== rowCurrency) {
        throw new Error(
          t("server.genericCsvFieldInvalid", {
            rowNumber: csvLine,
            field: headers[idx] ?? "Currency",
          }),
        );
      }
    }
    rowCurrencies[i] = rowCurrency;
  }

  const numericSamples: Array<{ raw: string; currency: Currency }> = [];
  for (let i = 0; i < dataRows.length; i += 1) {
    const raw = dataRows[i];
    const rowCurrency = rowCurrencies[i];
    if (!raw || !rowCurrency) continue;
    const indices =
      mapping.amountMode === "signed" ? [amountIdx, balanceIdx] : [debitIdx, creditIdx, balanceIdx];
    for (const idx of indices) {
      if (idx < 0) continue;
      const cell = raw[idx] ?? "";
      if (cell.trim()) numericSamples.push({ raw: cell, currency: rowCurrency });
    }
  }
  const resolvedNumberFormat = resolveNumberFormat(numericSamples, requestedNumberFormat);

  const resolvedSlash = resolveSlashFormat(
    dataRows.map((row) => row[dateIdx] ?? ""),
    mapping.dateFormat,
  );

  const occurrenceCounts = new Map<string, number>();
  const parsed: StatementRow[] = [];

  for (let i = 0; i < dataRows.length; i += 1) {
    const raw = dataRows[i];
    const rowCurrency = rowCurrencies[i];
    if (!raw || !rowCurrency) continue;
    const csvLine = i + 2;
    const zero = createMoney(0n, rowCurrency);

    const completedDate = parseDateValue(raw[dateIdx] ?? "", mapping.dateFormat, resolvedSlash);
    if (!completedDate) {
      throw new Error(
        t("server.genericCsvFieldInvalid", { rowNumber: csvLine, field: mapping.dateColumn }),
      );
    }

    const description = (raw[descIdx] ?? "").trim();
    const reference = refIdx >= 0 ? (raw[refIdx] ?? "").trim() : "";
    if (!description && !reference) {
      throw new Error(
        t("server.genericCsvFieldInvalid", {
          rowNumber: csvLine,
          field: mapping.descriptionColumn,
        }),
      );
    }

    let amount: Money;
    if (mapping.amountMode === "signed") {
      const value = parseExactMoney(raw[amountIdx] ?? "", rowCurrency, resolvedNumberFormat);
      if (!value) {
        throw new Error(
          t("server.genericCsvFieldInvalid", {
            rowNumber: csvLine,
            field: mapping.amountColumn ?? "Amount",
          }),
        );
      }
      amount = value;
    } else {
      const rawDebit = (raw[debitIdx] ?? "").trim();
      const rawCredit = (raw[creditIdx] ?? "").trim();
      const debit = rawDebit ? parseExactMoney(rawDebit, rowCurrency, resolvedNumberFormat) : null;
      const credit = rawCredit
        ? parseExactMoney(rawCredit, rowCurrency, resolvedNumberFormat)
        : null;
      if (rawDebit && !debit) {
        throw new Error(
          t("server.genericCsvFieldInvalid", {
            rowNumber: csvLine,
            field: mapping.debitColumn ?? "Debit",
          }),
        );
      }
      if (rawCredit && !credit) {
        throw new Error(
          t("server.genericCsvFieldInvalid", {
            rowNumber: csvLine,
            field: mapping.creditColumn ?? "Credit",
          }),
        );
      }
      const debitMinor = debit
        ? debit.minorUnits < 0n
          ? -debit.minorUnits
          : debit.minorUnits
        : 0n;
      const creditMinor = credit
        ? credit.minorUnits < 0n
          ? -credit.minorUnits
          : credit.minorUnits
        : 0n;
      if (debitMinor > 0n && creditMinor > 0n) {
        throw new Error(t("server.genericCsvSplitConflict", { rowNumber: csvLine }));
      }
      if (!rawDebit && !rawCredit) {
        throw new Error(
          t("server.genericCsvFieldInvalid", {
            rowNumber: csvLine,
            field: mapping.debitColumn ?? "Amount",
          }),
        );
      }
      amount = createMoney(creditMinor - debitMinor, rowCurrency);
    }

    let balance: Money = zero;
    let balanceMissing = true;
    if (balanceIdx >= 0) {
      const rawBal = (raw[balanceIdx] ?? "").trim();
      if (rawBal) {
        const parsedBal = parseExactMoney(rawBal, rowCurrency, resolvedNumberFormat);
        if (!parsedBal) {
          throw new Error(
            t("server.genericCsvFieldInvalid", {
              rowNumber: csvLine,
              field: mapping.balanceColumn ?? "Balance",
            }),
          );
        }
        balance = parsedBal;
        balanceMissing = false;
      } else {
        throw new Error(
          t("server.genericCsvFieldInvalid", {
            rowNumber: csvLine,
            field: mapping.balanceColumn ?? "Balance",
          }),
        );
      }
    }

    const baseKey = JSON.stringify([
      completedDate,
      description || reference,
      reference,
      amount.minorUnits.toString(),
      balanceMissing ? null : balance.minorUnits.toString(),
    ]);
    const occurrenceKey = JSON.stringify([rowCurrency, baseKey]);
    const occurrence = occurrenceCounts.get(occurrenceKey) ?? 0;
    occurrenceCounts.set(occurrenceKey, occurrence + 1);
    const transactionId = `csv_${createHash("sha256")
      .update(JSON.stringify([baseKey, occurrence]))
      .digest("hex")
      .slice(0, 24)}`;

    parsed.push({
      rowNumber: csvLine,
      account: accountName,
      transactionId,
      type: amount.minorUnits < 0n ? "DEBIT" : amount.minorUnits > 0n ? "CREDIT" : "ZERO",
      completedDate,
      description: description || reference,
      reference,
      amount,
      paymentAmount: amount,
      originalAmount: amount,
      fee: zero,
      balance,
      ...(balanceMissing ? { balanceMissing: true } : {}),
      exchangeRate: null,
    });
  }

  // Normalise ordering to newest-first (matching Revolut's rowNumber convention so all
  // wallet balance, bank statement, and balance sheet SQL queries work uniformly).
  // When a CSV contains multiple currencies via `currencyColumn`, check running balance
  // continuity independently per currency so unlike currencies are never combined.
  const hasAllBalances = balanceIdx >= 0 && parsed.every((row) => !row.balanceMissing);
  let chronological: boolean;
  if (hasAllBalances && parsed.length > 1) {
    const byCurrency = new Map<Currency, StatementRow[]>();
    for (const row of parsed) {
      const list = byCurrency.get(row.amount.currency) ?? [];
      list.push(row);
      byCurrency.set(row.amount.currency, list);
    }
    let sawOnlyOldestFirst = false;
    let sawOnlyNewestFirst = false;
    for (const [currency, currencyRows] of byCurrency) {
      if (currencyRows.length <= 1) continue;
      const validOldestFirst = checkDirection(currencyRows, true);
      const validNewestFirst = checkDirection(currencyRows, false);
      if (!validOldestFirst && !validNewestFirst) {
        throw new Error(
          t("server.genericCsvBalanceMismatch", {
            account: accountName,
            currency,
          }),
        );
      }
      if (validOldestFirst && !validNewestFirst) sawOnlyOldestFirst = true;
      if (validNewestFirst && !validOldestFirst) sawOnlyNewestFirst = true;
      if (sawOnlyOldestFirst && sawOnlyNewestFirst) {
        throw new Error(
          t("server.genericCsvBalanceMismatch", {
            account: accountName,
            currency,
          }),
        );
      }
    }
    if (sawOnlyOldestFirst) {
      chronological = true;
    } else if (sawOnlyNewestFirst) {
      chronological = false;
    } else {
      const first = parsed[0]?.completedDate ?? "";
      const last = parsed.at(-1)?.completedDate ?? "";
      chronological = first < last;
    }
  } else {
    const first = parsed[0]?.completedDate ?? "";
    const last = parsed.at(-1)?.completedDate ?? "";
    chronological = first < last;
  }

  const newestFirst = chronological ? parsed.toReversed() : parsed;
  return newestFirst.map((row, idx) => ({ ...row, rowNumber: idx + 2 }));
}
