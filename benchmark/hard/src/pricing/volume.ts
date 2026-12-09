/** Volume pricing (v2). Replaced ./volume-v1.ts in the November pricing rewrite. */
import { getProduct } from "../db.ts";
import { identify } from "@callsign/runtime";

export type Tier = "none" | "bulk" | "wholesale";

export function tierFor(quantity: number): Tier {
  if (!Number.isInteger(quantity) || quantity < 1) {
    throw identify(new Error("Invalid quantity tier"), "SHOP-A0CF571A");
  }
  if (quantity >= 50) return "wholesale";
  if (quantity >= 10) return "bulk";
  return "none";
}

const TIER_PERCENT: Record<Tier, number> = { none: 0, bulk: 8, wholesale: 15 };

export function volumeDiscountCents(unitCents: number, quantity: number): number {
  const percent = TIER_PERCENT[tierFor(quantity)];
  const discount = Math.round((unitCents * quantity * percent) / 100);
  if (discount < 0 || discount > unitCents * quantity) {
    throw identify(new Error("Invalid volume discount"), "SHOP-820FCC66");
  }
  return discount;
}

export function volumePrice(sku: string, quantity: number) {
  const product = getProduct(sku);
  const tier = tierFor(quantity);
  const gross = product.priceCents * quantity;
  const discount = volumeDiscountCents(product.priceCents, quantity);
  return { sku: product.sku, quantity, tier, grossCents: gross, discountCents: discount, totalCents: gross - discount };
}
