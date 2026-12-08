/**
 * The marketplace's money precision. Every `*_cents` field is a decimal with
 * 4 places ($0.000001, one USDC base unit). Amounts arrive as JSON numbers:
 * whole when whole, fractions otherwise (`9990.8444`). They are plain
 * numbers here; never round one to an integer before you mean to.
 */

/** Decimal places the marketplace keeps on a cents amount. */
export const CENTS_SCALE = 4;

const FACTOR = 10 ** CENTS_SCALE;

function roundHalfUp(value: number, factor: number): number {
  // Add a little to cancel binary error (0.00005 is stored as 0.0000499...).
  const scaled = Math.abs(value) * factor;
  const rounded = Math.floor(scaled + 0.5 + 1e-9) / factor;
  return Math.sign(value) * rounded;
}

/**
 * A cents amount rounded half up to the marketplace's precision. Takes a
 * number or a numeric string; `null` and `undefined` pass through.
 */
export function parseCents(value: number | string): number;
export function parseCents(value: number | string | null | undefined): number | null;
export function parseCents(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  let n: number;
  if (typeof value === "number") {
    n = value;
  } else if (typeof value === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(value)) {
    n = Number(value.trim());
  } else {
    throw new TypeError(`not a money amount: ${JSON.stringify(value)}`);
  }
  if (!Number.isFinite(n)) throw new TypeError(`not a money amount: ${String(value)}`);
  return roundHalfUp(n, FACTOR);
}

/** A charge rounded up to the marketplace's precision. */
export function ceilCents(value: number): number {
  return Math.ceil(value * FACTOR - 1e-9) / FACTOR;
}

/** A buyer authorization is whole cents: the amount rounded up to a cent. */
export function wholeCents(value: number): number {
  return Math.ceil(value - 1e-9);
}

/**
 * A cents amount as dollars for display: `$12.34`, `$1,234.56`, or
 * `$0.000756` for a sub-cent amount. Mirrors the marketplace's own format.
 */
export function formatUsd(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return "$0.00";
  const negative = cents < 0;
  // Dollars to 6 places, as an exact decimal string.
  const micros = Math.round(Math.abs(cents) * 10_000);
  const whole = Math.floor(micros / 1_000_000);
  let frac = String(micros % 1_000_000).padStart(6, "0").replace(/0+$/, "");
  if (frac.length < 2) frac = frac.padEnd(2, "0");
  const grouped = String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative ? "-" : ""}$${grouped}.${frac}`;
}
