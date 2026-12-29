import { TaxValidationError } from "./errors.ts";

export const taxTreatments = [
  "standard",
  "reduced",
  "zero",
  "exempt",
  "reverse-charge",
  "outside-scope",
] as const;

export type TaxTreatment = (typeof taxTreatments)[number];

export type TaxRateInput = {
  id: string;
  code: string;
  name: string;
  /** Exact non-negative canonical decimal percentage string (e.g. "20", "5", "7.75", "0"). */
  percentage: string;
  treatment: TaxTreatment;
  /** Whether input tax on purchases using this rate is recoverable by default. */
  recoverable?: boolean;
};

export type TaxRate = Readonly<{
  id: string;
  code: string;
  name: string;
  percentage: string;
  treatment: TaxTreatment;
  recoverable: boolean;
}>;

export type TaxSchedule = Readonly<{
  rates: readonly TaxRate[];
  get(id: string): TaxRate | undefined;
  getByCode(code: string): TaxRate | undefined;
  has(id: string): boolean;
}>;

const zeroOnlyTreatments = new Set<TaxTreatment>(["zero", "exempt", "outside-scope"]);
const defaultRecoverableTreatments = new Set<TaxTreatment>([
  "standard",
  "reduced",
  "zero",
  "reverse-charge",
]);

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isTaxTreatment(value: unknown): value is TaxTreatment {
  return typeof value === "string" && (taxTreatments as readonly string[]).includes(value);
}

/**
 * Parses an exact non-negative percentage string (e.g. "20", "7.75", "0") into a rational
 * fraction of 1 (so "20" -> 20 / 100, "7.75" -> 775 / 10000).
 */
export function parseTaxPercentage(percentage: string): {
  numerator: bigint;
  denominator: bigint;
} {
  if (typeof percentage !== "string") {
    throw new TaxValidationError(
      "invalid-tax-percentage",
      "Tax percentage must be a canonical non-negative decimal string",
    );
  }
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?$/.exec(percentage);
  if (!match || match[0] !== percentage) {
    throw new TaxValidationError("invalid-tax-percentage", `Invalid tax percentage: ${percentage}`);
  }
  const whole = match[1] ?? "0";
  const frac = match[2] ?? "";
  const scale = 10n ** BigInt(frac.length);
  const numerator = BigInt(whole) * scale + (frac ? BigInt(frac) : 0n);
  return { numerator, denominator: 100n * scale };
}

export function createTaxRate(input: TaxRateInput): TaxRate {
  const id = typeof input.id === "string" ? input.id.trim() : "";
  const code = typeof input.code === "string" ? input.code.trim() : "";
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!id || !code || !name) {
    throw new TaxValidationError(
      "invalid-tax-rate-id",
      "Tax rate id, code, and name must be non-empty strings",
    );
  }
  if (!isTaxTreatment(input.treatment)) {
    throw new TaxValidationError(
      "invalid-tax-treatment",
      `Invalid tax treatment: ${String(input.treatment)}`,
    );
  }
  const { numerator } = parseTaxPercentage(input.percentage);
  if (zeroOnlyTreatments.has(input.treatment) && numerator !== 0n) {
    throw new TaxValidationError(
      "invalid-tax-percentage",
      `Tax treatment ${input.treatment} requires a 0% rate, received ${input.percentage}%`,
    );
  }
  if (input.recoverable !== undefined && typeof input.recoverable !== "boolean") {
    throw new TaxValidationError(
      "invalid-tax-treatment",
      `Recoverable flag on tax rate ${id} must be a boolean`,
    );
  }
  const recoverable =
    input.recoverable !== undefined
      ? input.recoverable
      : defaultRecoverableTreatments.has(input.treatment);

  return Object.freeze({
    id,
    code,
    name,
    percentage: input.percentage,
    treatment: input.treatment,
    recoverable,
  });
}

export function createTaxSchedule(inputs: readonly TaxRateInput[]): TaxSchedule {
  const byId = new Map<string, TaxRate>();
  const byCode = new Map<string, TaxRate>();
  const rates: TaxRate[] = [];

  for (const input of inputs) {
    const rate = createTaxRate(input);
    if (byId.has(rate.id)) {
      throw new TaxValidationError("duplicate-tax-rate-id", `Duplicate tax rate id: ${rate.id}`);
    }
    if (byCode.has(rate.code)) {
      throw new TaxValidationError(
        "duplicate-tax-rate-code",
        `Duplicate tax rate code: ${rate.code}`,
      );
    }
    byId.set(rate.id, rate);
    byCode.set(rate.code, rate);
    rates.push(rate);
  }

  const sorted = Object.freeze(
    [...rates].sort((a, b) => compareAscii(a.code, b.code) || compareAscii(a.id, b.id)),
  );

  return Object.freeze({
    rates: sorted,
    get(id: string) {
      return byId.get(id);
    },
    getByCode(code: string) {
      return byCode.get(code);
    },
    has(id: string) {
      return byId.has(id);
    },
  });
}
