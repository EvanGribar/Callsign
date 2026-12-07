import { getProduct, type OrderLine } from "./db.ts";
import { identify } from "@resolve-errors/runtime";

export interface CartItem {
  sku: string;
  quantity: number | string;
}

export interface PricedCart {
  lines: OrderLine[];
  subtotalCents: number;
  weightGrams: number;
}

export function priceCart(items: CartItem[] | undefined): PricedCart {
  if (!items || items.length === 0) {
    throw identify(new Error("Cart is empty"), "SHOP-F020AA8D");
  }
  const merged = new Map<string, number>();
  for (const item of items) {
    // Form-based clients send quantities as strings.
    const quantity = typeof item.quantity === "string" ? Number(item.quantity) : item.quantity;
    if (!Number.isInteger(quantity) || quantity < 1) {
      throw identify(new RangeError("Invalid quantity"), "SHOP-77B4A59B");
    }
    const sku = item.sku.trim().toUpperCase();
    merged.set(sku, (merged.get(sku) ?? 0) + quantity);
  }
  const lines: OrderLine[] = [];
  let subtotalCents = 0;
  let weightGrams = 0;
  for (const [sku, quantity] of merged) {
    const product = getProduct(sku);
    if (quantity > product.maxPerOrder) {
      throw identify(new RangeError("Quantity exceeds per-order limit"), "SHOP-C4103056");
    }
    lines.push({ sku, quantity, unitCents: product.priceCents });
    subtotalCents += product.priceCents * quantity;
    weightGrams += product.weightGrams * quantity;
  }
  return { lines, subtotalCents, weightGrams };
}
