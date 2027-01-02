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
  CsvColumnCurrencyEvidence,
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
  "GST",
  "BTW",
  "TVA",
  "IVA",
  "HST",
  "QST",
  "WHT",
  "TPS",
  "TVQ",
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
  "OUT",
  "DEB",
  "CRD",
  "HAB",
  "BIJ",
  "AUS",
  "EIN",
  "UIT",
  "DIR",
  "IND",
  "FLG",
  "SGN",
  "EXP",
  "REV",
  "SAV",
  "CHK",
  "CUR",
  "NEW",
  "OLD",
  "VAL",
  "TXN",
  "PAY",
  "REC",
  "DUE",
  "STD",
  "EXT",
  "INT",
  "ORG",
  "SRC",
  "DST",
  "LOC",
  "END",
  "EOD",
  "MTD",
  "QTD",
  "YTD",
  "ACT",
  "TOT",
  "PRE",
  "SUB",
  "THE",
  "OUR",
  "FOR",
  "AND",
  "NOT",
  "NON",
  "PER",
  "VIA",
  "ANY",
  "ONE",
  "TWO",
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

const COMPOUND_SYMBOL_ALLOWED_CURRENCIES: Readonly<Record<string, ReadonlySet<Currency>>> = {
  A$: new Set<Currency>(["AUD"]),
  AU$: new Set<Currency>(["AUD"]),
  C$: new Set<Currency>(["CAD"]),
  CA$: new Set<Currency>(["CAD"]),
  "CN¥": new Set<Currency>(["CNY"]),
  "E£": new Set<Currency>(["EGP"]),
  HK$: new Set<Currency>(["HKD"]),
  "JP¥": new Set<Currency>(["JPY"]),
  MX$: new Set<Currency>(["MXN"]),
  NT$: new Set<Currency>(["TWD"]),
  NZ$: new Set<Currency>(["NZD"]),
  R$: new Set<Currency>(["BRL"]),
  S$: new Set<Currency>(["SGD"]),
  SG$: new Set<Currency>(["SGD"]),
  US$: new Set<Currency>(["USD"]),
};

const SYMBOL_ALLOWED_CURRENCIES: Readonly<Record<string, ReadonlySet<Currency>>> = {
  ...COMPOUND_SYMBOL_ALLOWED_CURRENCIES,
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
  "₦": new Set<Currency>(["NGN"]),
  "₴": new Set<Currency>(["UAH"]),
  "₫": new Set<Currency>(["VND"]),
};

const UNAMBIGUOUS_SYMBOL_CURRENCY: Readonly<Record<string, Currency>> = {
  A$: "AUD",
  AU$: "AUD",
  C$: "CAD",
  CA$: "CAD",
  "CN¥": "CNY",
  "E£": "EGP",
  HK$: "HKD",
  "JP¥": "JPY",
  MX$: "MXN",
  NT$: "TWD",
  NZ$: "NZD",
  R$: "BRL",
  S$: "SGD",
  SG$: "SGD",
  US$: "USD",
  "£": "GBP",
  "€": "EUR",
  "₹": "INR",
  "₩": "KRW",
  "₺": "TRY",
  "₪": "ILS",
  "₱": "PHP",
  "฿": "THB",
  "₦": "NGN",
  "₴": "UAH",
  "₫": "VND",
};

function stripHeaderCurrencySymbols(header: string, replacement = " "): string {
  const normalized = header.normalize("NFKC");
  return normalized.replace(
    /([\p{L}\p{M}]+)?(\p{Sc})/gu,
    (_match, rawPrefix: string | undefined) => {
      if (!rawPrefix) return replacement;
      if (KNOWN_SYMBOL_ADJACENT_HEADER_WORDS.has(rawPrefix.toLowerCase())) {
        // Preserve header words adjacent to a symbol (e.g. "Amount€" -> "Amount").
        return `${rawPrefix}${replacement}`;
      }
      // Strip compound currency prefixes (e.g. "C$", "US$", "S$", "E£") so they never leak as
      // standalone direction tokens like "c" or "s" during header tokenisation.
      return replacement;
    },
  );
}

interface StructuredHeaderToken {
  token: string;
  segment: number;
  depth: number;
  parenGroup: number;
  hyphenated: boolean;
  afterCoordinator: boolean;
}

const WORD_CHAR_PATTERN = /[\p{L}\p{N}]/u;

const CURRENCY_BOUNDARY_SENTINEL = "\u001f";

function tokenizeHeaderWithStructure(header: string): StructuredHeaderToken[] {
  // Replace currency symbols with a sentinel so currency boundaries ("in £", "in €", "in US$")
  // always split phrase segments even after compound currency prefixes are stripped.
  const prepared = stripHeaderCurrencySymbols(header, ` ${CURRENCY_BOUNDARY_SENTINEL} `)
    .replace(/([a-z\u00e0-\u00ff])([A-Z\u00c0-\u00de])/g, "$1 $2")
    .toLowerCase();
  const items: StructuredHeaderToken[] = [];
  let segment = 0;
  let depth = 0;
  let nextParenGroup = 0;
  const parenGroupStack: number[] = [0];
  let pendingCoordinator = false;
  let pos = 0;

  while (pos < prepared.length) {
    const ch = prepared[pos] ?? "";
    if (WORD_CHAR_PATTERN.test(ch)) {
      const start = pos;
      while (pos < prepared.length && WORD_CHAR_PATTERN.test(prepared[pos] ?? "")) {
        pos += 1;
      }
      const end = pos;
      const token = prepared.slice(start, end);
      const prevChar = start > 0 ? (prepared[start - 1] ?? "") : "";
      const prevPrevChar = start > 1 ? (prepared[start - 2] ?? "") : "";
      const nextChar = end < prepared.length ? (prepared[end] ?? "") : "";
      const nextNextChar = end + 1 < prepared.length ? (prepared[end + 1] ?? "") : "";
      const hyphenated =
        (prevChar === "-" && WORD_CHAR_PATTERN.test(prevPrevChar)) ||
        (nextChar === "-" && WORD_CHAR_PATTERN.test(nextNextChar));
      items.push({
        token,
        segment,
        depth,
        parenGroup: parenGroupStack[parenGroupStack.length - 1] ?? 0,
        hyphenated,
        afterCoordinator: pendingCoordinator,
      });
      pendingCoordinator = false;
      continue;
    }

    if (ch === CURRENCY_BOUNDARY_SENTINEL) {
      segment += 1;
      pendingCoordinator = false;
      pos += 1;
      continue;
    }
    if (ch === "(" || ch === "[") {
      depth += 1;
      nextParenGroup += 1;
      parenGroupStack.push(nextParenGroup);
      pos += 1;
      continue;
    }
    if (ch === ")" || ch === "]") {
      depth = Math.max(0, depth - 1);
      if (parenGroupStack.length > 1) parenGroupStack.pop();
      pos += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      pos += 1;
      continue;
    }
    if (ch === "&") {
      pendingCoordinator = true;
      pos += 1;
      continue;
    }
    const prevChar = pos > 0 ? (prepared[pos - 1] ?? "") : "";
    const nextChar = pos + 1 < prepared.length ? (prepared[pos + 1] ?? "") : "";
    let isIntraWordJoiner =
      ch === "_" ||
      ((ch === "-" || ch === "/" || ch === "'" || ch === "’") &&
        WORD_CHAR_PATTERN.test(prevChar) &&
        WORD_CHAR_PATTERN.test(nextChar));
    // Keep spaced direction pairs such as "Debit / Credit" or "D / C" in the same phrase segment
    // while still splitting clause separators such as "D/C / VAT inclusive".
    if (!isIntraWordJoiner && ch === "/") {
      const prevTok = items[items.length - 1]?.token ?? "";
      let nextPos = pos + 1;
      while (nextPos < prepared.length && /\s/.test(prepared[nextPos] ?? "")) {
        nextPos += 1;
      }
      const nextWordStart = nextPos;
      while (nextPos < prepared.length && WORD_CHAR_PATTERN.test(prepared[nextPos] ?? "")) {
        nextPos += 1;
      }
      const nextWord = prepared.slice(nextWordStart, nextPos);
      if (prevTok && nextWord && TRAILING_DIRECTION_PAIR_KEYS.has(`${prevTok}:${nextWord}`)) {
        isIntraWordJoiner = true;
      }
    }
    if (!isIntraWordJoiner && depth === 0) {
      segment += 1;
      pendingCoordinator = false;
    }
    pos += 1;
  }
  return items;
}

function tokenizeHeader(header: string): string[] {
  return tokenizeHeaderWithStructure(header).map((item) => item.token);
}

function hasAdjacentTokenPair(tokens: readonly string[], first: string, second: string): boolean {
  for (let i = 0; i + 1 < tokens.length; i += 1) {
    if (tokens[i] === first && tokens[i + 1] === second) return true;
  }
  return false;
}

const DEBIT_QUALIFIER_TOKENS = new Set([
  "debit",
  "débit",
  "debet",
  "dbit",
  "dbt",
  "dr",
  "db",
  "deb",
  "outflow",
  "withdrawal",
  "withdrawals",
  "soll",
  "af",
  "ausgang",
  "uitgaven",
  "sortie",
]);

const CREDIT_QUALIFIER_TOKENS = new Set([
  "credit",
  "crédit",
  "crdt",
  "cdt",
  "cr",
  "cred",
  "inflow",
  "deposit",
  "deposits",
  "haben",
  "bij",
  "eingang",
  "inkomsten",
  "entrée",
  "entree",
]);

const DEBIT_PHRASES: ReadonlyArray<readonly [string, string]> = [
  ["money", "out"],
  ["paid", "out"],
  ["cash", "out"],
  ["pay", "out"],
  ["amount", "out"],
  ["betrag", "aus"],
  ["bedrag", "uit"],
];

const CREDIT_PHRASES: ReadonlyArray<readonly [string, string]> = [
  ["money", "in"],
  ["paid", "in"],
  ["cash", "in"],
  ["pay", "in"],
  ["betrag", "ein"],
  ["bedrag", "in"],
];

const DIRECTION_INDICATOR_STANDALONE_TOKENS = new Set([
  "direction",
  "sign",
  "vorzeichen",
  "teken",
  "sens",
  "dc",
  "cd",
  "dbcr",
  "crdb",
  "drcr",
  "crdr",
  "crdtdbit",
  "dbitcrdt",
  "cdtdbtind",
  "dbtcdtind",
  "cdind",
  "dcind",
  "afbij",
  "sollhaben",
  "sollhabenkz",
  "inout",
  "outin",
  "sh",
  "hs",
  "shk",
  "shkz",
]);

const DIRECTION_INDICATOR_NOUN_TOKENS = new Set([
  "indicator",
  "ind",
  "flag",
  "sign",
  "direction",
  "dir",
  "marker",
  "kz",
  "kennzeichen",
]);

const ANCILLARY_NON_AMOUNT_TOKENS = new Set([
  "fee",
  "fees",
  "frais",
  "gebühr",
  "gebühren",
  "gebuehr",
  "gebuehren",
  "kosten",
  "entgelt",
  "spesen",
  "provisie",
  "provision",
  "charge",
  "charges",
  "commission",
  "commissions",
  "tax",
  "vat",
  "gst",
  "mwst",
  "btw",
  "tva",
  "steuer",
  "steuern",
  "impôt",
  "impot",
  "impôts",
  "impots",
  "belasting",
  "interest",
  "zins",
  "zinsen",
  "rente",
  "intérêt",
  "interet",
  "intérêts",
  "interets",
  "rate",
  "fx",
  "exchange",
  "converted",
  "conversion",
  "translation",
  "revaluation",
  "orig",
  "original",
  "balance",
  "saldo",
  "solde",
  "eindsaldo",
  "count",
  "cnt",
  "qty",
  "quantity",
  "number",
  "no",
  "num",
  "id",
  "ref",
  "reference",
  "referenz",
  "referentie",
  "code",
  "note",
  "notes",
  "memo",
  "description",
  "date",
  "datum",
  "time",
  "timestamp",
  "account",
  "iban",
  "bic",
  "card",
  "name",
  "bank",
  "category",
  "status",
  "type",
  "flag",
  "indicator",
  "ind",
  "sign",
  "direction",
  "dir",
  "marker",
  "limit",
  "percent",
  "percentage",
  "pct",
  "ratio",
  "discount",
  "rebate",
  "cashback",
  "points",
  "reward",
]);

const ANCILLARY_COMPOUND_PATTERN =
  /(?:geb[uü]hr|gebuehr|kosten|steuer|zins|entgelt|spesen|provision|frais)/i;

const FEE_QUALIFIER_PREPOSITIONS = new Set([
  "after",
  "before",
  "less",
  "minus",
  "plus",
  "ex",
  "excl",
  "excluding",
  "inc",
  "incl",
  "including",
  "without",
  "with",
]);

const COMPACT_DIRECTION_INDICATOR_PATTERN =
  /(?:(?:credit|crdt|cdt)(?:debit|dbit|dbt)|(?:debit|dbit|dbt)(?:credit|crdt|cdt)|sollhaben|habensoll|afbij|bijaf|(?:credit|debit|crdt|dbit|cdt|dbt|soll|haben)(?:indicator|ind|flag|sign|direction|dir|marker|kz|kennzeichen))/i;

const BENIGN_SPLIT_AMOUNT_TOKENS = new Set([
  "transaction",
  "tx",
  "txn",
  "payment",
  "line",
  "total",
  "gross",
  "net",
  "amount",
  "amt",
  "value",
  "val",
  "sum",
  "betrag",
  "bedrag",
  "montant",
  "money",
  "paid",
  "cash",
  "pay",
  "funds",
]);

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

function isPrepositionalCurrencyIn(
  header: string,
  tokens: readonly string[],
  inIdx: number,
): boolean {
  const nextTok = tokens[inIdx + 1];
  if (nextTok?.length !== 3 || !isIsoCurrencyCode(nextTok.toUpperCase())) {
    return false;
  }
  const normalized = stripHeaderCurrencySymbols(header);
  for (const match of normalized.matchAll(/(?:^|[\s(])in\s+([A-Za-z]{3})(?=$|[^A-Za-z0-9])/gi)) {
    if ((match[1] ?? "").toLowerCase() === nextTok) return true;
  }
  return false;
}

const PRIMARY_AMOUNT_NOUN_TOKENS = new Set([
  "amount",
  "amt",
  "value",
  "betrag",
  "bedrag",
  "montant",
]);

const CONVERSION_HEAD_NOUNS = new Set([
  "conversion",
  "converted",
  "fx",
  "exchange",
  "translation",
  "revaluation",
  "rate",
]);

const CURRENCY_CLAUSE_PREPOSITIONS = new Set(["in", "to", "into", "from", "as", "at"]);

const ADJUSTMENT_HEAD_NOUNS = new Set([
  "fee",
  "fees",
  "charge",
  "charges",
  "surcharge",
  "surcharges",
  "commission",
  "commissions",
  "cost",
  "costs",
  "deduction",
  "deductions",
  "adjustment",
  "adjustments",
  "withholding",
  "interchange",
  "spread",
  "markup",
  "tax",
  "taxes",
  "vat",
  "gst",
  "mwst",
  "btw",
  "tva",
  "iva",
  "steuer",
  "steuern",
  "impôt",
  "impot",
  "impôts",
  "impots",
  "belasting",
  "interest",
  "zins",
  "zinsen",
  "rente",
  "intérêt",
  "interet",
  "intérêts",
  "interets",
  "discount",
  "discounts",
  "rebate",
  "rebates",
  "frais",
  "gebühr",
  "gebühren",
  "gebuehr",
  "gebuehren",
  "kosten",
  "spesen",
  "entgelt",
  "entgelte",
  "provision",
  "provisionen",
]);

const DIRECTION_PAIR_LOOKAHEAD_STOP_TOKENS = new Set([
  ...FEE_QUALIFIER_PREPOSITIONS,
  ...DIRECTION_INDICATOR_STANDALONE_TOKENS,
  ...DIRECTION_INDICATOR_NOUN_TOKENS,
  "code",
  "type",
  "status",
  "value",
  "val",
  "col",
  "column",
  "field",
  "label",
  "id",
  "ref",
  "of",
  "net",
  "gross",
  "currency",
  "curr",
  "ccy",
]);

const TAX_QUALIFIER_NOUNS = new Set(["tax", "taxes", "vat", "gst", "mwst", "btw", "tva", "iva"]);

const TAX_TREATMENT_QUALIFIERS = new Set([
  "inclusive",
  "exclusive",
  "incl",
  "inc",
  "excl",
  "exc",
  "ex",
  "included",
  "excluded",
  "exempt",
  "free",
  "paid",
]);

const STANDALONE_PAREN_DIRECTION_QUALIFIERS = new Set([
  ...DIRECTION_INDICATOR_STANDALONE_TOKENS,
  ...DIRECTION_INDICATOR_NOUN_TOKENS,
  "code",
  "type",
  "status",
  "value",
  "val",
  "col",
  "column",
  "field",
  "label",
  "id",
  "ref",
]);

// Only natural-language payment/flow pairs can legitimately modify a following fee/adjustment noun
// (e.g. "Debit/Credit Card Fees", "Cash-In/Out Fees"). Abbreviated accounting direction codes
// ("D/C", "DR/CR", "S/H", "Af/Bij", "Soll/Haben", "DBIT/CRDT") are unconditionally direction markers.
const FEE_MODIFIER_CAPABLE_DIRECTION_PAIRS = new Set([
  "debit:credit",
  "credit:debit",
  "débit:crédit",
  "crédit:débit",
  "in:out",
  "out:in",
]);

function isAdjustmentHeadToken(token: string): boolean {
  return ADJUSTMENT_HEAD_NOUNS.has(token) || ANCILLARY_COMPOUND_PATTERN.test(token);
}

const FEE_MODIFIER_IN_NEXT_TOKENS = new Set(["person", "store", "app", "branch", "network"]);
const FEE_MODIFIER_IN_PREV_TOKENS = new Set(["cash", "pay", "paid", "money"]);

function isFeeModifierIn(
  items: readonly StructuredHeaderToken[],
  idx: number,
  pairSegment: number,
): boolean {
  const item = items[idx];
  if (item?.token !== "in") return false;
  if (item.hyphenated) return true;
  const prevItem = idx > 0 ? items[idx - 1] : undefined;
  const nextItem = items[idx + 1];
  if (
    prevItem &&
    prevItem.segment === pairSegment &&
    prevItem.depth === item.depth &&
    FEE_MODIFIER_IN_PREV_TOKENS.has(prevItem.token)
  ) {
    return true;
  }
  if (
    nextItem &&
    nextItem.segment === pairSegment &&
    nextItem.depth === item.depth &&
    FEE_MODIFIER_IN_NEXT_TOKENS.has(nextItem.token)
  ) {
    return true;
  }
  return false;
}

const TRAILING_DIRECTION_PAIR_KEYS = new Set([
  "d:c",
  "c:d",
  "dr:cr",
  "cr:dr",
  "s:h",
  "h:s",
  "in:out",
  "out:in",
  "af:bij",
  "bij:af",
  "soll:haben",
  "haben:soll",
  "debit:credit",
  "credit:debit",
  "débit:crédit",
  "crédit:débit",
  "dbit:crdt",
  "crdt:dbit",
  "dbt:cdt",
  "cdt:dbt",
]);

/**
 * Strips trailing prepositional adjustment clauses on a primary transaction-amount header
 * (e.g. "Net Amount After Credit Card Fees (GBP)", "Net Amount After Debit/Credit Card Fees (GBP)",
 * "Net Amount After Cash-In/Out Fees (GBP)", "Net Amount After Debit/Credit In-Person Fees (GBP)",
 * "Net Amount After Discount (GBP)") so adjustment nouns are not misread as standalone ancillary
 * columns, direction phrases, or direction indicators, while preserving pure FX-conversion headers
 * ("Amount After FX Conversion to £", "Amount After Currency Translation to £") and genuine
 * direction-indicator suffixes ("Amount After Fees Sign", "Amount After Fees Flag",
 * "Amount After Fees D/C (VAT inclusive)", "Amount After Fees D/C Code", "Amount After Fees DR/CR",
 * "Amount After Fees Debit/Credit", "Amount After Fees In/Out").
 */
function effectiveAmountTokens(header: string): string[] {
  const tokenItems = tokenizeHeaderWithStructure(header);
  const tokens = tokenItems.map((item) => item.token);
  const amountNounIdx = tokens.findIndex((tok) => PRIMARY_AMOUNT_NOUN_TOKENS.has(tok));
  if (amountNounIdx < 0) return tokens;

  for (let i = amountNounIdx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i] ?? "";
    const prev = tokens[i - 1] ?? "";
    const startsQualifierClause =
      FEE_QUALIFIER_PREPOSITIONS.has(tok) || (tok === "of" && (prev === "net" || prev === "gross"));
    if (!startsQualifierClause) continue;
    const trailingItems = tokenItems.slice(i + 1);
    const trailingTokens = tokens.slice(i + 1);
    // Preserve genuine direction-indicator suffixes anywhere in the trailing clause (e.g.
    // "Amount After Fees Sign", "Amount After Fees Flag", "Amount After Fees D/C (in GBP)",
    // "Amount After Fees D/C (VAT inclusive)", "Amount After Settlement D/C in £ VAT inclusive",
    // "Amount After Settlement D/C / VAT inclusive", "Amount After Debit/Credit Fees D/C"),
    // while allowing direction pairs that modify a following fee/adjustment head noun within the
    // same clause segment and parenthesis depth (e.g. "Debit/Credit (Card) Fees", "Service Charges
    // and Debit/Credit Card Fees", "Tax and Cash-In/Out Fees", "Debit/Credit In-Person Fees").
    let hasTrailingDirectionPair = false;
    for (let j = 0; j + 1 < trailingItems.length; j += 1) {
      const firstItem = trailingItems[j];
      const secondItem = trailingItems[j + 1];
      if (!firstItem || !secondItem) continue;
      const pairKey = `${firstItem.token}:${secondItem.token}`;
      if (!TRAILING_DIRECTION_PAIR_KEYS.has(pairKey)) continue;
      const sameContext =
        firstItem.segment === secondItem.segment && firstItem.depth === secondItem.depth;
      const canModifyFeeNoun = FEE_MODIFIER_CAPABLE_DIRECTION_PAIRS.has(pairKey);
      let hadAdjustmentInCurrentClause = false;
      if (canModifyFeeNoun && sameContext && !firstItem.afterCoordinator) {
        for (let b = j - 1; b >= 0; b -= 1) {
          const prevItem = trailingItems[b];
          if (!prevItem) break;
          if (prevItem.segment !== firstItem.segment || prevItem.depth < firstItem.depth) break;
          if (prevItem.depth > firstItem.depth) continue;
          if (prevItem.token === "and") break;
          if (isAdjustmentHeadToken(prevItem.token)) {
            hadAdjustmentInCurrentClause = true;
            break;
          }
          if (prevItem.afterCoordinator) break;
        }
      }
      let modifiesAdjustmentNoun = false;
      if (canModifyFeeNoun && sameContext && !hadAdjustmentInCurrentClause) {
        const pairSegment = firstItem.segment;
        const pairDepth = firstItem.depth;
        const parenGroupCounts = new Map<number, number>();
        for (const item of trailingItems) {
          if (item.parenGroup > 0) {
            parenGroupCounts.set(item.parenGroup, (parenGroupCounts.get(item.parenGroup) ?? 0) + 1);
          }
        }
        for (let k = j + 2; k < trailingItems.length; k += 1) {
          const item = trailingItems[k];
          if (!item || item.segment !== pairSegment || item.depth < pairDepth) break;
          const afterTok = item.token;
          // Inside parentheses, stop on currency boundaries ("(GBP)", "(in GBP)", "(in Sterling)",
          // "(local currency)") and on standalone parenthesised direction qualifiers ("(Code)",
          // "(Type)", "(Status)", "(Column)") while skipping benign multi-word or fee modifiers
          // such as "(Card)", "(Card Type)", "(Card (Visa) Type)", or "(including VAT)".
          if (item.depth > pairDepth) {
            const isStandaloneParenToken = (parenGroupCounts.get(item.parenGroup) ?? 0) === 1;
            if (
              (afterTok.length === 3 && isIsoCurrencyCode(afterTok.toUpperCase())) ||
              afterTok === "currency" ||
              afterTok === "curr" ||
              afterTok === "ccy" ||
              (afterTok === "in" && !isFeeModifierIn(trailingItems, k, pairSegment)) ||
              (isStandaloneParenToken && STANDALONE_PAREN_DIRECTION_QUALIFIERS.has(afterTok))
            ) {
              break;
            }
            continue;
          }
          if (DIRECTION_PAIR_LOOKAHEAD_STOP_TOKENS.has(afterTok)) break;
          if (afterTok.length === 3 && isIsoCurrencyCode(afterTok.toUpperCase())) break;
          // Stop on currency prepositions ("in Sterling", "in GBP", "in local currency", "to EUR")
          // while explicitly permitting recognised fee modifiers ("In Person", "In Store", "Cash In").
          if (CURRENCY_CLAUSE_PREPOSITIONS.has(afterTok) && !item.hyphenated) {
            if (afterTok !== "in" || !isFeeModifierIn(trailingItems, k, pairSegment)) break;
          }
          if (isAdjustmentHeadToken(afterTok)) {
            const nextTok = trailingItems[k + 1]?.token ?? "";
            if (
              TAX_QUALIFIER_NOUNS.has(afterTok) &&
              (TAX_TREATMENT_QUALIFIERS.has(nextTok) || /^\d+$/.test(nextTok))
            ) {
              break;
            }
            modifiesAdjustmentNoun = true;
            break;
          }
        }
      }
      if (modifiesAdjustmentNoun) continue;
      hasTrailingDirectionPair = true;
      break;
    }
    const hasTrailingDirectionIndicator =
      trailingTokens.some(
        (t) =>
          DIRECTION_INDICATOR_STANDALONE_TOKENS.has(t) || DIRECTION_INDICATOR_NOUN_TOKENS.has(t),
      ) || hasTrailingDirectionPair;
    if (hasTrailingDirectionIndicator) continue;
    // Find the last semantic head token in the trailing clause (ignoring trailing currency codes
    // and currency prepositions like "in GBP", "to GBP", "to £", "into EUR").
    let headTok = "";
    for (let j = trailingTokens.length - 1; j >= 0; j -= 1) {
      const candidate = trailingTokens[j] ?? "";
      if (candidate.length === 3 && isIsoCurrencyCode(candidate.toUpperCase())) continue;
      if (CURRENCY_CLAUSE_PREPOSITIONS.has(candidate)) continue;
      headTok = candidate;
      break;
    }
    if (headTok && !CONVERSION_HEAD_NOUNS.has(headTok)) {
      return tokens.slice(0, i);
    }
  }
  return tokens;
}

function hasStandaloneLetterQualifier(header: string, letter: "d" | "c"): boolean {
  // Strip currency symbols (e.g. "C$", "US$"), French/elided contractions ("Date d'opération"),
  // and trailing adjustment clauses before checking standalone D/C tokens.
  const cleaned = stripHeaderCurrencySymbols(header).replace(/\b[dc]['’]/gi, " ");
  return effectiveAmountTokens(cleaned).includes(letter);
}

function hasOutDirectionPhrase(header: string): boolean {
  const tokens = effectiveAmountTokens(header);
  return tokens[0] === "out" || DEBIT_PHRASES.some(([a, b]) => hasAdjacentTokenPair(tokens, a, b));
}

function hasDebitQualifier(header: string): boolean {
  const tokens = effectiveAmountTokens(header);
  return (
    hasOutDirectionPhrase(header) ||
    tokens.some((tok) => DEBIT_QUALIFIER_TOKENS.has(tok)) ||
    hasStandaloneLetterQualifier(header, "d")
  );
}

function hasCreditQualifier(
  header: string,
  options: { hasPairedOutColumn?: boolean } = {},
): boolean {
  const tokens = effectiveAmountTokens(header);
  if (tokens[0] === "in") return true;
  if (tokens.some((tok) => CREDIT_QUALIFIER_TOKENS.has(tok))) return true;
  if (CREDIT_PHRASES.some(([a, b]) => hasAdjacentTokenPair(tokens, a, b))) return true;
  for (let i = 0; i + 1 < tokens.length; i += 1) {
    if (
      tokens[i] === "amount" &&
      tokens[i + 1] === "in" &&
      (options.hasPairedOutColumn || !isPrepositionalCurrencyIn(header, tokens, i + 1))
    ) {
      return true;
    }
  }
  return hasStandaloneLetterQualifier(header, "c");
}

function hasAncillaryNonAmountToken(header: string): boolean {
  return effectiveAmountTokens(header).some(
    (tok) => ANCILLARY_NON_AMOUNT_TOKENS.has(tok) || ANCILLARY_COMPOUND_PATTERN.test(tok),
  );
}

function isDirectionIndicatorHeader(header: string): boolean {
  if (/^[+-]\s*\/\s*[+-]$/.test(header.trim())) return true;
  const tokens = effectiveAmountTokens(header);
  if (tokens.length === 0) return false;
  const compact = tokens.join("");
  if (COMPACT_DIRECTION_INDICATOR_PATTERN.test(compact)) return true;
  const tokenSet = new Set(tokens);
  if (tokens.some((tok) => DIRECTION_INDICATOR_STANDALONE_TOKENS.has(tok))) return true;
  const hasDAndC =
    hasStandaloneLetterQualifier(header, "d") && hasStandaloneLetterQualifier(header, "c");
  const hasSAndH = tokenSet.has("s") && tokenSet.has("h");
  const hasInAndOut = tokenSet.has("in") && tokenSet.has("out");
  const hasDebit = hasDebitQualifier(header);
  const hasCredit = hasCreditQualifier(header);
  if (hasDAndC || hasSAndH || hasInAndOut || (hasDebit && hasCredit)) return true;
  if (
    (hasDebit || hasCredit || tokens.some((tok) => PRIMARY_AMOUNT_NOUN_TOKENS.has(tok))) &&
    tokens.some((tok) => DIRECTION_INDICATOR_NOUN_TOKENS.has(tok))
  ) {
    return true;
  }
  return false;
}

/**
 * Requires positive evidence that a column header represents a transaction debit or credit
 * monetary amount (excluding direction flags, fees, taxes, balances, counts, and unknown nouns).
 */
function isTransactionSplitCandidate(
  header: string,
  side: "debit" | "credit",
  options: { hasPairedOutColumn?: boolean } = {},
): boolean {
  if (isDirectionIndicatorHeader(header)) return false;
  const hasDebit = hasDebitQualifier(header);
  const hasCredit = hasCreditQualifier(header, options);
  if (side === "debit" ? !hasDebit || hasCredit : !hasCredit || hasDebit) return false;

  const tokens = tokenizeHeader(header);
  if (
    tokens.some(
      (tok) => ANCILLARY_NON_AMOUNT_TOKENS.has(tok) || ANCILLARY_COMPOUND_PATTERN.test(tok),
    )
  ) {
    return false;
  }

  const sideTokens = side === "debit" ? DEBIT_QUALIFIER_TOKENS : CREDIT_QUALIFIER_TOKENS;
  const sidePhrases = side === "debit" ? DEBIT_PHRASES : CREDIT_PHRASES;
  const sideLetter = side === "debit" ? "d" : "c";
  const sideEdgeWord = side === "debit" ? "out" : "in";
  const consumed = new Set<number>();
  if (tokens[0] === sideEdgeWord) consumed.add(0);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i] ?? "";
    if (sideTokens.has(tok) || tok === sideLetter) consumed.add(i);
    for (const [first, second] of sidePhrases) {
      if (tok === first && tokens[i + 1] === second) {
        consumed.add(i);
        consumed.add(i + 1);
      }
    }
    if (
      side === "credit" &&
      tok === "amount" &&
      tokens[i + 1] === "in" &&
      (options.hasPairedOutColumn || !isPrepositionalCurrencyIn(header, tokens, i + 1))
    ) {
      consumed.add(i);
      consumed.add(i + 1);
    }
  }
  for (let i = 0; i < tokens.length; i += 1) {
    if (consumed.has(i)) continue;
    const tok = tokens[i] ?? "";
    if (BENIGN_SPLIT_AMOUNT_TOKENS.has(tok)) continue;
    if (tok.length === 3 && isIsoCurrencyCode(tok.toUpperCase())) continue;
    // Allow preposition "in" immediately preceding an ISO currency code (e.g. "Debit (in EUR)").
    if (tok === "in" && isPrepositionalCurrencyIn(header, tokens, i)) continue;
    return false;
  }
  return true;
}

function isNonZeroMonetaryCell(raw: string): boolean {
  const stripped = stripMoneyDecorators(raw);
  if (!stripped) return false;
  return /[1-9]/.test(stripped.core);
}

function isValidMonetaryCore(core: string): boolean {
  return (
    /^\d+(?:\.\d+)?$/.test(core) ||
    /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(core) ||
    /^\d{1,3}(?:[ \u00A0\u202F']\d{3})+(?:\.\d+)?$/.test(core) ||
    /^\d+(?:,\d+)?$/.test(core) ||
    /^\d{1,3}(?:\.\d{3})+(?:,\d+)?$/.test(core) ||
    /^\d{1,3}(?:[ \u00A0\u202F']\d{3})+(?:,\d+)?$/.test(core)
  );
}

function classifyMoneyLikeCell(raw: string): {
  isNumeric: boolean;
  isUnadornedBinaryFlag: boolean;
} {
  const trimmed = raw.trim();
  const stripped = stripMoneyDecorators(trimmed);
  if (!stripped || !isValidMonetaryCore(stripped.core)) {
    return { isNumeric: false, isUnadornedBinaryFlag: false };
  }
  const isUnadornedBinaryFlag =
    stripped.symbol === null && !stripped.negative && (trimmed === "0" || trimmed === "1");
  return { isNumeric: true, isUnadornedBinaryFlag };
}

function isExplicitAlphabeticDirectionCell(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "-" || trimmed === "+") return false;
  return classifyDirectionToken(trimmed) !== null || /^(?:dbit|crdt|dbt|cdt)$/i.test(trimmed);
}

function rawHeaderHasDirectionEvidence(header: string): boolean {
  if (/^[+-]\s*\/\s*[+-]$/.test(header.trim())) return true;
  const tokens = tokenizeHeader(header);
  if (tokens.length === 0) return false;
  if (COMPACT_DIRECTION_INDICATOR_PATTERN.test(tokens.join(""))) return true;
  if (tokens.some((tok) => DIRECTION_INDICATOR_STANDALONE_TOKENS.has(tok))) return true;
  for (let i = 0; i + 1 < tokens.length; i += 1) {
    if (TRAILING_DIRECTION_PAIR_KEYS.has(`${tokens[i] ?? ""}:${tokens[i + 1] ?? ""}`)) return true;
  }
  return false;
}

/**
 * Shared direction-column validator used by BOTH inspection and authoritative parsing in both
 * signed and split amount modes.
 * Checks EVERY recognised direction-indicator column (regardless of description/reference mapping)
 * and fails closed on unfamiliar tokens (e.g. "DBIT"/"CRDT" or flag values "1"/"0"), positive
 * debits, negative credits, split-column direction contradictions, or unsigned signed-mode layouts
 * accompanied by a direction-indicator column (even when its cells are blank).
 */
function findConflictingDirectionColumn(
  headers: string[],
  rows: string[][],
  mode:
    | { kind: "signed"; amountColIdx: number }
    | { kind: "split"; debitIdx: number; creditIdx: number },
  excludedIndices: ReadonlySet<number>,
): number {
  if (mode.kind === "signed" && mode.amountColIdx < 0) return -1;
  if (mode.kind === "split" && (mode.debitIdx < 0 || mode.creditIdx < 0)) return -1;

  for (let i = 0; i < headers.length; i += 1) {
    if (excludedIndices.has(i)) continue;
    if (mode.kind === "signed" && i === mode.amountColIdx) continue;
    if (mode.kind === "split" && (i === mode.debitIdx || i === mode.creditIdx)) continue;
    const header = (headers[i] ?? "").trim();
    const isDirectionByHeader = isDirectionIndicatorHeader(header);
    // Safety net: if a column's raw header contains direction-indicator tokens/pairs and either
    // contains explicit alphabetic direction markers ("D", "C", "DBIT", "CRDT", etc.) or contains
    // non-monetary cells with no valid non-binary monetary cells, validate it as a direction column.
    const isDirectionByCells =
      !isDirectionByHeader &&
      rawHeaderHasDirectionEvidence(header) &&
      (rows.some((row) => isExplicitAlphabeticDirectionCell(row[i] ?? "")) ||
        (rows.some((row) => {
          const rawCell = (row[i] ?? "").trim();
          return rawCell.length > 0 && !classifyMoneyLikeCell(rawCell).isNumeric;
        }) &&
          !rows.some((row) => {
            const rawCell = (row[i] ?? "").trim();
            if (!rawCell) return false;
            const cell = classifyMoneyLikeCell(rawCell);
            return cell.isNumeric && !cell.isUnadornedBinaryFlag;
          })));
    if (!isDirectionByHeader && !isDirectionByCells) continue;

    if (mode.kind === "signed") {
      let sawAnyAmount = false;
      let sawNegativeAmount = false;
      for (const row of rows) {
        const rawDir = (row[i] ?? "").trim();
        const rawAmt = (row[mode.amountColIdx] ?? "").trim();
        const stripped = rawAmt ? stripMoneyDecorators(rawAmt) : null;
        if (stripped) {
          sawAnyAmount = true;
          if (stripped.negative && /[1-9]/.test(stripped.core)) sawNegativeAmount = true;
        }
        if (!rawDir) continue;
        const dir = classifyDirectionToken(rawDir);
        // Unfamiliar tokens in a recognised direction header (e.g. DBIT/CRDT, 1/0) must fail closed.
        if (dir === null) return i;
        if (dir === "debit" && stripped && !stripped.negative) return i;
        if (dir === "credit" && stripped?.negative) return i;
      }
      // Even a blank D/C column alongside unsigned amounts cannot safely be treated as signed.
      if (sawAnyAmount && !sawNegativeAmount) return i;
    } else {
      for (const row of rows) {
        const rawDir = (row[i] ?? "").trim();
        if (!rawDir) continue;
        const dir = classifyDirectionToken(rawDir);
        if (dir === null) return i;
        const hasDebit = isNonZeroMonetaryCell(row[mode.debitIdx] ?? "");
        const hasCredit = isNonZeroMonetaryCell(row[mode.creditIdx] ?? "");
        if (dir === "debit" && hasCredit) return i;
        if (dir === "credit" && hasDebit) return i;
      }
    }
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

const KNOWN_SYMBOL_ADJACENT_HEADER_WORDS = new Set([
  "amount",
  "total",
  "value",
  "betrag",
  "bedrag",
  "montant",
  "balance",
  "saldo",
  "solde",
  "debit",
  "débit",
  "credit",
  "crédit",
  "gross",
  "net",
  "fee",
]);

function extractCurrencySymbols(
  text: string,
  options: { allowHeaderWords?: boolean } = {},
): string[] {
  const found: string[] = [];
  // Normalise compatible Unicode forms (e.g. full-width "Ｅ£" -> "E£", "ＵＳ＄" -> "US$") before
  // extracting every Unicode currency symbol and any adjacent Unicode letter/combining prefix so
  // non-ASCII compound prefixes are preserved and unresolved prefixes (e.g. "ABÇÐ£") fail closed.
  const normalized = text.normalize("NFKC");
  for (const match of normalized.matchAll(/([\p{L}\p{M}]+)?(\p{Sc})/gu)) {
    const rawPrefix = match[1] ?? "";
    const sym = normalizeCurrencySymbol(match[2] ?? "");
    let token: string;
    if (
      !rawPrefix ||
      (options.allowHeaderWords && KNOWN_SYMBOL_ADJACENT_HEADER_WORDS.has(rawPrefix.toLowerCase()))
    ) {
      token = sym;
    } else {
      token = `${rawPrefix.toUpperCase()}${sym}`;
    }
    if (token && !found.includes(token)) {
      found.push(token);
    }
  }
  return found;
}

function headerCurrencySymbols(header: string): string[] {
  return extractCurrencySymbols(header, { allowHeaderWords: true });
}

function headerCurrencyCodes(header: string): string[] {
  const normalized = stripHeaderCurrencySymbols(header);
  const found: string[] = [];
  // 1. Explicit 3-letter currency labels inside parenthesised or bracketed groups regardless of
  //    casing or qualifier ordering (e.g. "(SOL)", "(gbx net)", "[net btc]", "(gross cnh)",
  //    "(in try)", "[try]"), excluding only known non-currency prose and tax/reporting qualifiers
  //    ("end", "day", "GST", "BTW", "TVA", "Out", "Net").
  for (const group of normalized.matchAll(/\(([^)]+)\)|\[([^\]]+)\]/g)) {
    const inner = (group[1] ?? group[2] ?? "").trim();
    for (const match of inner.matchAll(/(?:^|[^A-Za-z0-9])([A-Za-z]{3})(?=$|[^A-Za-z0-9])/g)) {
      const code = (match[1] ?? "").toUpperCase();
      if (code && !NON_CURRENCY_PARENTHESIZED.has(code) && !found.includes(code)) {
        found.push(code);
      }
    }
  }
  // 1b. Explicit "in <3-letter code>" contexts outside brackets (e.g. "Amount in GBX", "Amount in BTC").
  for (const match of normalized.matchAll(
    /(?:^|[\s([_/-])in\s+([A-Za-z]{3})(?=$|[^A-Za-z0-9])/gi,
  )) {
    const code = (match[1] ?? "").toUpperCase();
    if (code && !NON_CURRENCY_PARENTHESIZED.has(code) && !found.includes(code)) {
      found.push(code);
    }
  }
  // 2. Separator-delimited 3-letter ISO currency tokens anywhere in the header, including
  //    underscore-separated headers (e.g. "Amount_Debit_USD", "Amount_try", "Soll_try",
  //    "Amount_CLF"), camelCase suffixes ("amountUSD"), and multi-word qualifiers ("Amount (in try)",
  //    "Amount in pen (net)").
  const separated = normalized.replace(/([a-z])([A-Z]{3})(?=$|[^A-Za-z0-9])/g, "$1 $2");
  for (const match of separated.matchAll(/(^|[^A-Za-z0-9])([A-Za-z]{3})(?=$|[^A-Za-z0-9])/g)) {
    const sep = match[1] ?? "";
    const raw = match[2] ?? "";
    const upper = raw.toUpperCase();
    if (!isIsoCurrencyCode(upper)) continue;
    const matchStart = (match.index ?? 0) + sep.length;
    const matchEnd = (match.index ?? 0) + match[0].length;
    const before = separated.slice(0, matchStart);
    const after = separated.slice(matchEnd);
    const isTrailingToken = after.trim().length === 0;
    const isExplicitCodeSeparator =
      sep === "_" ||
      sep === "-" ||
      sep === "/" ||
      sep === "(" ||
      sep === "[" ||
      /^[)\]_/-]/.test(after);
    const hasExplicitCurrencyPrefix =
      /(?:^|[\s([_/-])(?:in|amount|debit|credit|balance|betrag|bedrag|montant|saldo|solde|soll|haben)\s+$/i.test(
        before,
      );
    // Skip lowercase English prose collisions (e.g. "All transactions", "Top balance") only when
    // they appear as non-trailing prose words outside explicit currency contexts.
    if (
      LOWERCASE_ENGLISH_COLLISIONS.has(upper) &&
      raw !== upper &&
      !isExplicitCodeSeparator &&
      !isTrailingToken &&
      !hasExplicitCurrencyPrefix
    ) {
      continue;
    }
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
): {
  currency?: Currency;
  currencyColumn?: string;
  currencyAmbiguous?: boolean;
  detectedCurrencyColumnValue?: Currency;
} {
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

  // Collect independent dedicated currency-column evidence BEFORE monetary validation so
  // removing a malformed or conflicting monetary column still retains explicit column currency.
  const currencyCols = currencyColumnIndices(headers, rows, dateColumnIndex);
  const currencyColValues = new Set<string>();
  if (currencyCols.length > 0) {
    for (const row of rows) {
      for (const idx of currencyCols) {
        const value = row[idx]?.trim().toUpperCase();
        if (value) currencyColValues.add(value);
      }
    }
  }
  const singleCurrencyColValue =
    currencyColValues.size === 1 ? [...currencyColValues][0] : undefined;
  const detectedCurrencyColumnValue: Currency | undefined =
    singleCurrencyColValue && isCurrency(singleCurrencyColValue)
      ? singleCurrencyColValue
      : undefined;
  const withDetectedCol = (
    res: Omit<ReturnType<typeof detectCurrencySuggestion>, "detectedCurrencyColumnValue">,
  ) => ({
    ...res,
    ...(detectedCurrencyColumnValue ? { detectedCurrencyColumnValue } : {}),
  });

  if (sawMalformedSymbol) return withDetectedCol({ currencyAmbiguous: true });
  if (headerCurrencies.size > 1) return withDetectedCol({ currencyAmbiguous: true });

  if (currencyCols.length > 0) {
    if (currencyColValues.size === 1) {
      if (!detectedCurrencyColumnValue) return { currencyAmbiguous: true };
      for (const headerCode of headerCurrencies) {
        if (headerCode !== detectedCurrencyColumnValue) {
          return withDetectedCol({ currencyAmbiguous: true });
        }
      }
      for (const sym of allSymbols) {
        if (!symbolCompatibleWith(sym, detectedCurrencyColumnValue)) {
          return withDetectedCol({ currencyAmbiguous: true });
        }
      }
      return withDetectedCol({ currency: detectedCurrencyColumnValue });
    }
    if (currencyColValues.size > 1) {
      // Suggest per-row currencyColumn only when there is a single unambiguous currency header,
      // every sampled currency is supported, and no monetary header or cell symbol contradicts it.
      const supportedCodes = [...currencyColValues].filter((code): code is Currency =>
        isCurrency(code),
      );
      const firstCol = currencyCols[0];
      if (
        currencyCols.length !== 1 ||
        firstCol === undefined ||
        supportedCodes.length !== currencyColValues.size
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
  // Leave currency unset when the statement carries no currency evidence so the UI applies the
  // company's default reporting currency consistently on both initial load and column remapping.
  return {};
}

function buildColumnCurrencyEvidence(
  headers: string[],
  rows: string[][],
): Record<string, CsvColumnCurrencyEvidence> {
  const result: Record<string, CsvColumnCurrencyEvidence> = {};
  for (let idx = 0; idx < headers.length; idx += 1) {
    const header = headers[idx] ?? "";
    if (!header) continue;
    const codes = new Set<string>(headerCurrencyCodes(header));
    const symbols = new Set<string>(headerCurrencySymbols(header));
    let sawMalformed = false;
    for (const row of rows) {
      const raw = (row[idx] ?? "").trim();
      if (!raw) continue;
      const stripped = stripMoneyDecorators(raw);
      if (!stripped) {
        if (/\p{Sc}/u.test(raw)) sawMalformed = true;
        continue;
      }
      if (stripped.symbol) symbols.add(stripped.symbol);
    }
    if (sawMalformed || codes.size > 1) {
      result[header] = { ambiguous: true };
      continue;
    }
    if (codes.size === 1) {
      const only = [...codes][0];
      if (!only || !isCurrency(only)) {
        result[header] = { ambiguous: true };
        continue;
      }
      const compatible = [...symbols].every((sym) =>
        Boolean(SYMBOL_ALLOWED_CURRENCIES[sym]?.has(only)),
      );
      result[header] = compatible
        ? { currency: only, compatibleCurrencies: [only] }
        : { ambiguous: true };
      continue;
    }
    if (symbols.size >= 1) {
      let intersection: Set<Currency> | undefined;
      let hasUnknownSymbol = false;
      for (const sym of symbols) {
        const allowed = SYMBOL_ALLOWED_CURRENCIES[sym];
        if (!allowed || allowed.size === 0) {
          hasUnknownSymbol = true;
          break;
        }
        if (intersection === undefined) {
          intersection = new Set<Currency>(allowed);
        } else {
          const next = new Set<Currency>();
          for (const code of intersection) {
            if (allowed.has(code)) next.add(code);
          }
          intersection = next;
        }
      }
      if (hasUnknownSymbol || !intersection || intersection.size === 0) {
        result[header] = { ambiguous: true };
      } else if (symbols.size === 1) {
        const onlySym = [...symbols][0];
        const unambiguous = onlySym ? UNAMBIGUOUS_SYMBOL_CURRENCY[onlySym] : undefined;
        result[header] = unambiguous
          ? { currency: unambiguous, compatibleCurrencies: [unambiguous] }
          : { ambiguous: true, compatibleCurrencies: [...intersection] };
      } else {
        // Multiple compatible symbols (e.g. "$" and "US$") remain ambiguous without an explicit
        // currency column, while retaining their intersected compatibility set (["USD"]) so a
        // dedicated Currency column keeps resolving cleanly when other columns are remapped.
        result[header] = { ambiguous: true, compatibleCurrencies: [...intersection] };
      }
    }
  }
  return result;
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
    let rest = input;
    const leading = /^(?:\s*(?:[\p{L}\p{M}]+)?\p{Sc})+\s*/u.exec(rest)?.[0] ?? "";
    if (leading) {
      for (const sym of extractCurrencySymbols(leading, { allowHeaderWords: false })) {
        foundSymbols.add(sym);
      }
      rest = rest.slice(leading.length);
    }
    const trailing = /\s*(?:(?:[\p{L}\p{M}]+)?\p{Sc}\s*)+$/u.exec(rest)?.[0] ?? "";
    if (trailing) {
      for (const sym of extractCurrencySymbols(trailing, { allowHeaderWords: false })) {
        foundSymbols.add(sym);
      }
      rest = rest.slice(0, rest.length - trailing.length);
    }
    return rest.trim();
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
  // Strip currency symbol if placed between sign and digits (e.g. "-£48.50", "-CA$100.00", "-€ 1.234,56").
  value = stripEdgeSymbols(value);
  // Reject residual embedded currency symbols (e.g. "1€2", "1₽2") so inspection and parsing agree.
  if (!value || foundSymbols.size > 1 || /\p{Sc}/u.test(value)) return null;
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
  // Exclude direction-indicator columns (e.g. "Debit flag", "Transaction Debit Indicator", "Af Bij",
  // "D/C", "In/Out", "S/H") from all monetary column candidates, and require positive
  // transaction-amount evidence for split debit/credit candidates. Resolve paired out/in columns
  // together so "Amount out EUR" + "Amount in EUR" maps as split while standalone "AMOUNT IN EUR"
  // remains a signed amount.
  const monetaryCandidateHeaders = headers.filter((header) => !isDirectionIndicatorHeader(header));
  const hasPairedOutColumn = monetaryCandidateHeaders.some(
    (header) => !hasAncillaryNonAmountToken(header) && hasOutDirectionPhrase(header),
  );
  const splitOptions = { hasPairedOutColumn };
  const debitSplitCandidates = monetaryCandidateHeaders.filter((header) =>
    isTransactionSplitCandidate(header, "debit", splitOptions),
  );
  const creditSplitCandidates = monetaryCandidateHeaders.filter((header) =>
    isTransactionSplitCandidate(header, "credit", splitOptions),
  );
  const hasAmbiguousSplitCandidates =
    debitSplitCandidates.length > 1 || creditSplitCandidates.length > 1;
  const debitColumn =
    !hasAmbiguousSplitCandidates && debitSplitCandidates.length === 1
      ? debitSplitCandidates[0]
      : undefined;
  const creditColumn =
    !hasAmbiguousSplitCandidates && creditSplitCandidates.length === 1
      ? creditSplitCandidates[0]
      : undefined;
  const balanceColumn = matchHeader(
    monetaryCandidateHeaders.filter(
      (header) =>
        header !== dateColumn &&
        header !== descriptionColumn &&
        header !== referenceColumn &&
        header !== debitColumn &&
        header !== creditColumn,
    ),
    [
      /^balance\s*\([^)]*\)$/i,
      /^running balance$/i,
      /^balance$/i,
      /^saldo/i,
      /^solde/i,
      /^eindsaldo/i,
      /balance|saldo|solde/i,
    ],
  );
  // Never match debit/credit-qualified headers, ancillary monetary fields (e.g. "Amount (Fees)",
  // "Fee Amount", "Montant des frais", "Gebührenbetrag", "Converted amount (CAD)"), or the
  // balance column as signed transaction amounts. Withhold automatic selection whenever multiple
  // plausible signed monetary columns remain (e.g. "Net Amount" vs "Amount (Gross)",
  // "Amount (Gross)" vs "Net Amount After Fees", "Amount" vs "Value (GBP)"), or whenever
  // competing split candidates exist (preventing unsigned magnitude fallback).
  const signedCandidateHeaders = monetaryCandidateHeaders.filter(
    (header) =>
      header !== dateColumn &&
      header !== descriptionColumn &&
      header !== referenceColumn &&
      header !== balanceColumn &&
      header !== debitColumn &&
      header !== creditColumn &&
      !hasDebitQualifier(header) &&
      !hasCreditQualifier(header, splitOptions) &&
      !hasAncillaryNonAmountToken(header),
  );
  const plausibleSignedAmountHeaders = signedCandidateHeaders.filter(
    (header) =>
      /amount|betrag|bedrag|montant/i.test(header.trim()) ||
      tokenizeHeader(header).some((tok) => PRIMARY_AMOUNT_NOUN_TOKENS.has(tok)),
  );
  const amountColumn =
    !hasAmbiguousSplitCandidates && plausibleSignedAmountHeaders.length === 1
      ? plausibleSignedAmountHeaders[0]
      : undefined;

  const dataRows = rows.slice(1);
  // Give a recognised split debit/credit pair precedence over competing weak or unsigned amount
  // columns (such as "Converted amount (CAD)" or an unsigned magnitude column).
  const useSplit = Boolean(debitColumn && creditColumn);
  const hasUnmatchedDirectionalCandidate =
    !useSplit && (debitSplitCandidates.length > 0 || creditSplitCandidates.length > 0);
  const dateColIdx = dateColumn ? headers.indexOf(dateColumn) : -1;
  const rawAmountColIdx = !useSplit && amountColumn ? headers.indexOf(amountColumn) : -1;
  // If an unmatched directional monetary column (e.g. "Debit" without "Credit", or "Credit"
  // without "Debit") coexists with a candidate signed column (e.g. "Value (GBP)"), require both
  // row-level sign consistency across every row (including non-credited rows alongside Credit)
  // AND genuine strictly negative signed evidence (never bypassed by "-0.00" or credit-only rows).
  const unmatchedDebitIndices = !useSplit
    ? debitSplitCandidates.map((name) => headers.indexOf(name)).filter((idx) => idx >= 0)
    : [];
  const unmatchedCreditIndices = !useSplit
    ? creditSplitCandidates.map((name) => headers.indexOf(name)).filter((idx) => idx >= 0)
    : [];
  let inconsistentWithUnmatchedDirection = false;
  if (hasUnmatchedDirectionalCandidate && rawAmountColIdx >= 0) {
    let hasStrictlyNegative = false;
    for (const row of dataRows) {
      const amtRaw = row[rawAmountColIdx] ?? "";
      const amtStripped = stripMoneyDecorators(amtRaw);
      const amtNonZero = isNonZeroMonetaryCell(amtRaw);
      if (amtStripped?.negative && amtNonZero) hasStrictlyNegative = true;

      if (unmatchedDebitIndices.length > 0) {
        const rowHasDebit = unmatchedDebitIndices.some((idx) =>
          isNonZeroMonetaryCell(row[idx] ?? ""),
        );
        if (rowHasDebit) {
          if (!amtStripped?.negative || !amtNonZero) {
            inconsistentWithUnmatchedDirection = true;
            break;
          }
        } else if (amtNonZero && (!amtStripped || amtStripped.negative)) {
          inconsistentWithUnmatchedDirection = true;
          break;
        }
      }
      if (unmatchedCreditIndices.length > 0) {
        const rowHasCredit = unmatchedCreditIndices.some((idx) =>
          isNonZeroMonetaryCell(row[idx] ?? ""),
        );
        if (rowHasCredit) {
          if (!amtStripped || amtStripped.negative || !amtNonZero) {
            inconsistentWithUnmatchedDirection = true;
            break;
          }
        } else if (amtNonZero && !amtStripped?.negative) {
          inconsistentWithUnmatchedDirection = true;
          break;
        }
      }
    }
    if (!hasStrictlyNegative) inconsistentWithUnmatchedDirection = true;
  }
  const amountColIdx = inconsistentWithUnmatchedDirection ? -1 : rawAmountColIdx;
  const debitColIdx = useSplit && debitColumn ? headers.indexOf(debitColumn) : -1;
  const creditColIdx = useSplit && creditColumn ? headers.indexOf(creditColumn) : -1;
  const excludedForDirection = new Set([dateColIdx].filter((idx) => idx >= 0));
  const hasBlockingDirectionColumn = useSplit
    ? findConflictingDirectionColumn(
        headers,
        dataRows,
        { kind: "split", debitIdx: debitColIdx, creditIdx: creditColIdx },
        excludedForDirection,
      ) >= 0
    : amountColIdx >= 0 &&
      findConflictingDirectionColumn(
        headers,
        dataRows,
        { kind: "signed", amountColIdx },
        excludedForDirection,
      ) >= 0;
  const effectiveAmountColumn =
    !useSplit && !inconsistentWithUnmatchedDirection && !hasBlockingDirectionColumn
      ? amountColumn
      : undefined;
  const effectiveDebitColumn = useSplit && !hasBlockingDirectionColumn ? debitColumn : undefined;
  const effectiveCreditColumn = useSplit && !hasBlockingDirectionColumn ? creditColumn : undefined;
  const monetaryColumnIndices = [
    ...(useSplit ? [effectiveDebitColumn, effectiveCreditColumn] : [effectiveAmountColumn]),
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
  const columnCurrencyEvidence = buildColumnCurrencyEvidence(headers, dataRows);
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
      ? effectiveDebitColumn && effectiveCreditColumn
        ? { debitColumn: effectiveDebitColumn, creditColumn: effectiveCreditColumn }
        : {}
      : effectiveAmountColumn
        ? { amountColumn: effectiveAmountColumn }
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
    ...(Object.keys(columnCurrencyEvidence).length > 0 ? { columnCurrencyEvidence } : {}),
    ...(currencySuggestion.detectedCurrencyColumnValue
      ? { detectedCurrencyColumnValue: currencySuggestion.detectedCurrencyColumnValue }
      : {}),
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
  const excludedForDirection = new Set([dateIdx, mappedCurrencyIdx].filter((idx) => idx >= 0));
  if (balanceIdx >= 0 && isDirectionIndicatorHeader(mapping.balanceColumn ?? "")) {
    throw new Error(
      t("server.genericCsvDirectionColumnUnsupported", {
        column: mapping.balanceColumn ?? "Balance",
      }),
    );
  }
  if (mapping.amountMode === "signed") {
    amountIdx = colIndex(mapping.amountColumn);
    if (isDirectionIndicatorHeader(mapping.amountColumn ?? "")) {
      throw new Error(
        t("server.genericCsvDirectionColumnUnsupported", {
          column: mapping.amountColumn ?? "Amount",
        }),
      );
    }
    // Validate ALL recognised direction-indicator columns independently of description/reference
    // mappings so mapping "Af Bij" as referenceColumn, leaving D/C blank with unsigned amounts,
    // or using unfamiliar tokens (e.g. DBIT/CRDT) can never bypass sign protection.
    const conflictIdx = findConflictingDirectionColumn(
      headers,
      dataRows,
      { kind: "signed", amountColIdx: amountIdx },
      excludedForDirection,
    );
    if (conflictIdx >= 0) {
      throw new Error(
        t("server.genericCsvDirectionColumnUnsupported", {
          column: headers[conflictIdx] ?? "Direction",
        }),
      );
    }
  } else {
    debitIdx = colIndex(mapping.debitColumn);
    creditIdx = colIndex(mapping.creditColumn);
    // Reject mapping a direction-indicator flag column as a monetary debit/credit column, and
    // verify any independent direction-indicator column agrees with the resolved split direction.
    if (
      isDirectionIndicatorHeader(mapping.debitColumn ?? "") ||
      isDirectionIndicatorHeader(mapping.creditColumn ?? "")
    ) {
      throw new Error(
        t("server.genericCsvDirectionColumnUnsupported", {
          column: isDirectionIndicatorHeader(mapping.debitColumn ?? "")
            ? (mapping.debitColumn ?? "Debit")
            : (mapping.creditColumn ?? "Credit"),
        }),
      );
    }
    const conflictIdx = findConflictingDirectionColumn(
      headers,
      dataRows,
      { kind: "split", debitIdx, creditIdx },
      excludedForDirection,
    );
    if (conflictIdx >= 0) {
      throw new Error(
        t("server.genericCsvDirectionColumnUnsupported", {
          column: headers[conflictIdx] ?? "Direction",
        }),
      );
    }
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
