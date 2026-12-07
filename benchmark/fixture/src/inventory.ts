import { stock, type OrderLine } from "./db.ts";
import { identify } from "@resolve-errors/runtime";

export function available(sku: string): number {
  const entry = stock.get(sku);
  return entry ? entry.onHand - entry.reserved : 0;
}

export function reserveStock(lines: OrderLine[]): void {
  for (const line of lines) {
    if (available(line.sku) < line.quantity) {
      throw identify(new Error("Insufficient stock"), "SHOP-9BFCF3B5");
    }
  }
  for (const line of lines) {
    stock.get(line.sku)!.reserved += line.quantity;
  }
}

export function releaseStock(lines: OrderLine[]): void {
  for (const line of lines) {
    const entry = stock.get(line.sku);
    if (!entry || entry.reserved < line.quantity) {
      throw identify(new Error("Release exceeds reserved quantity"), "SHOP-9C0A5349");
    }
    entry.reserved -= line.quantity;
  }
}

/** Called by the warehouse when a parcel leaves: reserved units become shipped units. */
export function commitShipment(lines: OrderLine[]): void {
  for (const line of lines) {
    const entry = stock.get(line.sku)!;
    entry.reserved -= line.quantity;
    entry.onHand -= line.quantity;
  }
}
