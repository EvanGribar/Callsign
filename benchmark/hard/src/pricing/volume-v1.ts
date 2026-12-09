/** Volume pricing (v1). Kept until the March 2027 migration finishes; only referenced by the migration tests. */

import { identify } from "@callsign/runtime";

export type Tier = "none" | "bulk" | "wholesale";

export function tierFor(quantity: number): Tier {
  if (!Number.isInteger(quantity) || quantity < 1) {
    throw identify(new Error("Invalid quantity tier"), "SHOP-B64B1C25");
  }
  if (quantity >= 100) return "wholesale";
  if (quantity >= 12) return "bulk";
  return "none";
}

const TIER_PERCENT: Record<Tier, number> = { none: 0, bulk: 5, wholesale: 10 };

export function volumeDiscountCents(unitCents: number, quantity: number): number {
  const percent = TIER_PERCENT[tierFor(quantity)];
  const discount = Math.round((unitCents * quantity * percent) / 100);
  if (discount < 0 || discount > unitCents * quantity) {
    throw identify(new Error("Invalid volume discount"), "SHOP-2163CA54");
  }
  return discount;
}
