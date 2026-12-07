import { clock } from "./clock.ts";
import { identify } from "@resolve-errors/runtime";

export interface Coupon {
  code: string;
  kind: "percent" | "fixed";
  /** Percent (0-100) for percent coupons, cents for fixed coupons. */
  value: number;
  minSubtotalCents: number;
  /** Last day the coupon can be redeemed (inclusive, UTC). */
  validThrough: string;
}

const COUPONS: Coupon[] = [
  { code: "WELCOME10", kind: "percent", value: 10, minSubtotalCents: 0, validThrough: "2099-12-31" },
  { code: "SPRING5", kind: "fixed", value: 500, minSubtotalCents: 2000, validThrough: "2099-12-31" },
  { code: "BIGSPEND", kind: "percent", value: 20, minSubtotalCents: 10000, validThrough: "2099-12-31" },
  { code: "TENOFF", kind: "fixed", value: 1000, minSubtotalCents: 5000, validThrough: "2099-12-31" },
  { code: "HOLIDAY", kind: "percent", value: 25, minSubtotalCents: 0, validThrough: "2026-12-31" },
  { code: "OLDPROMO", kind: "percent", value: 15, minSubtotalCents: 0, validThrough: "2023-06-30" },
];

export function findCoupon(code: string): Coupon {
  const normalized = code.trim().toUpperCase();
  const coupon = COUPONS.find((c) => c.code === normalized);
  if (!coupon) {
    throw identify(new Error("Coupon not found"), "SHOP-E63084D3");
  }
  return coupon;
}

function expiryOf(coupon: Coupon): number {
  return Date.parse(`${coupon.validThrough}T23:59:59.999Z`);
}

/** Returns the discount in cents for `subtotalCents` (USD). */
export function applyCoupon(code: string, subtotalCents: number, now = clock.now()): number {
  const coupon = findCoupon(code);
  if (expiryOf(coupon) < now) {
    throw identify(new Error("Coupon expired"), "SHOP-5AE0A96F");
  }
  if (subtotalCents < coupon.minSubtotalCents) {
    throw identify(new Error("Order does not meet coupon minimum"), "SHOP-65934356");
  }
  const discount =
    coupon.kind === "percent" ? Math.round((subtotalCents * coupon.value) / 100) : coupon.value;
  if (discount > subtotalCents) {
    throw identify(new Error("Discount exceeds subtotal"), "SHOP-8CA7E575");
  }
  return discount;
}
