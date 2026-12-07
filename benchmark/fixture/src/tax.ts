/** Sales tax / VAT rates by region, in basis points. */
import { identify } from "@resolve-errors/runtime";

const RATES_BPS: Record<string, number> = {
  "US-CA": 725,
  "US-NY": 400,
  "US-OR": 0,
  "CA-ON": 1300,
  "CA-QC": 1498,
  DE: 1900,
  FR: 2000,
  GB: 2000,
};

export function taxRateFor(region: string): number {
  const rate = RATES_BPS[region.toUpperCase()];
  if (rate === undefined) {
    throw identify(new Error("Unsupported tax region"), "SHOP-F7ED49BB");
  }
  return rate;
}

/** Tax is charged on the discounted subtotal. Shipping is not taxed. */
export function computeTax(taxableCents: number, region: string): number {
  const tax = Math.round((taxableCents * taxRateFor(region)) / 10_000);
  if (!Number.isFinite(tax) || tax < 0) {
    throw identify(new Error("Computed tax is invalid"), "SHOP-BB2CBC54");
  }
  return tax;
}
