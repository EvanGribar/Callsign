import type { Currency } from "./db.ts";
import { identify } from "@resolve-errors/runtime";

/** Units of each currency per 1 USD. Refreshed nightly in production. */
const RATES: Record<Currency, number> = { USD: 1, EUR: 0.92, GBP: 0.79, CAD: 1.36 };

export function convertCents(amountCents: number, from: string, to: string): number {
  const fromRate = RATES[from as Currency];
  const toRate = RATES[to as Currency];
  if (fromRate === undefined || toRate === undefined) {
    throw identify(new Error("Unsupported currency"), "SHOP-17A3C073");
  }
  return Math.round((amountCents / fromRate) * toRate);
}

export function formatMoney(amountCents: number, currency: Currency): string {
  return `${(amountCents / 100).toFixed(2)} ${currency}`;
}
