/** In-memory data store. Stands in for the production database in this service. */
import { outbox } from "./notifications.ts";
import type { Address } from "./shipping.ts";
import { identify } from "@resolve-errors/runtime";

export type Role = "customer" | "support" | "admin";

export interface User {
  id: string;
  email: string;
  role: Role;
  country: string;
  region: string;
  currency: Currency;
  defaultAddress?: Address;
}

export type Currency = "USD" | "EUR" | "GBP" | "CAD";

export interface Product {
  sku: string;
  name: string;
  priceCents: number;
  weightGrams: number;
  maxPerOrder: number;
}

export interface OrderLine {
  sku: string;
  quantity: number;
  unitCents: number;
}

export type OrderStatus = "paid" | "shipped" | "cancelled" | "refunded";

export interface Order {
  id: string;
  userId: string;
  lines: OrderLine[];
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  shippingCents: number;
  totalCents: number;
  currency: Currency;
  status: OrderStatus;
  chargeId: string;
  capturedCents: number;
  refundedCents: number;
  createdAt: number;
}

export interface Session {
  userId: string;
  expiresAt: number;
}

const users = new Map<string, User>([
  ["usr_alice", { id: "usr_alice", email: "alice@example.com", role: "customer", country: "US", region: "US-CA", currency: "USD",
    defaultAddress: { name: "Alice Ng", line1: "1 Market St", city: "San Francisco", postalCode: "94105", country: "US", region: "US-CA" } }],
  ["usr_bob", { id: "usr_bob", email: "bob@example.com", role: "customer", country: "DE", region: "DE", currency: "EUR" }],
  ["usr_carol", { id: "usr_carol", email: "carol@example.com", role: "admin", country: "US", region: "US-NY", currency: "USD" }],
  ["usr_dan", { id: "usr_dan", email: "dan@example.com", role: "support", country: "GB", region: "GB", currency: "GBP" }],
  ["usr_7Hq2", { id: "usr_7Hq2", email: "erin@example.com", role: "customer", country: "CA", region: "CA-ON", currency: "CAD" }],
]);

const products = new Map<string, Product>([
  ["MUG-01", { sku: "MUG-01", name: "Enamel mug", priceCents: 1800, weightGrams: 350, maxPerOrder: 10 }],
  ["TEE-02", { sku: "TEE-02", name: "Logo tee", priceCents: 2499, weightGrams: 200, maxPerOrder: 5 }],
  ["BAG-03", { sku: "BAG-03", name: "Canvas tote", priceCents: 3249, weightGrams: 450, maxPerOrder: 5 }],
  ["LMP-04", { sku: "LMP-04", name: "Desk lamp", priceCents: 8999, weightGrams: 2100, maxPerOrder: 2 }],
  ["STK-05", { sku: "STK-05", name: "Sticker pack", priceCents: 499, weightGrams: 20, maxPerOrder: 50 }],
  ["CHR-06", { sku: "CHR-06", name: "Studio chair", priceCents: 24900, weightGrams: 14500, maxPerOrder: 1 }],
]);

export const stock = new Map<string, { onHand: number; reserved: number }>([
  ["MUG-01", { onHand: 40, reserved: 0 }],
  ["TEE-02", { onHand: 25, reserved: 0 }],
  ["BAG-03", { onHand: 12, reserved: 0 }],
  ["LMP-04", { onHand: 4, reserved: 0 }],
  ["STK-05", { onHand: 500, reserved: 0 }],
  ["CHR-06", { onHand: 3, reserved: 0 }],
]);

const orders = new Map<string, Order>();

export const sessions = new Map<string, Session>([
  ["tok_alice", { userId: "usr_alice", expiresAt: Date.UTC(2099, 0, 1) }],
  ["tok_bob", { userId: "usr_bob", expiresAt: Date.UTC(2099, 0, 1) }],
  ["tok_carol", { userId: "usr_carol", expiresAt: Date.UTC(2099, 0, 1) }],
  ["tok_dan", { userId: "usr_dan", expiresAt: Date.UTC(2099, 0, 1) }],
  ["tok_erin", { userId: "usr_7Hq2", expiresAt: Date.UTC(2099, 0, 1) }],
  // Sessions issued by the SSO bridge store expiry as Unix seconds.
  ["tok_sso_dan", { userId: "usr_dan", expiresAt: 4_102_444_800 }],
  ["tok_stale", { userId: "usr_alice", expiresAt: Date.UTC(2020, 0, 1) }],
]);

export function getUser(id: string): User {
  const user = users.get(id.trim());
  if (!user) {
    throw identify(new Error("User not found"), "SHOP-5594D068");
  }
  return user;
}

export function getProduct(sku: string): Product {
  const product = products.get(sku.trim().toUpperCase());
  if (!product) {
    throw identify(new Error("Product not found"), "SHOP-0A59EEB8");
  }
  return product;
}

export function getOrderRecord(id: string): Order {
  const order = orders.get(id.trim().toLowerCase());
  if (!order) {
    throw identify(new Error("Order not found"), "SHOP-A3CE9CBA");
  }
  return order;
}

export function saveOrder(order: Order): void {
  orders.set(order.id, order);
}

let sequence = 1000;
export function nextOrderId(): string {
  sequence += 1;
  return `ord_${sequence}`;
}

/** Test helper: restores the seed state. */
export function resetStore(): void {
  orders.clear();
  outbox.length = 0;
  sequence = 1000;
  for (const entry of stock.values()) entry.reserved = 0;
  stock.get("MUG-01")!.onHand = 40;
  stock.get("TEE-02")!.onHand = 25;
  stock.get("BAG-03")!.onHand = 12;
  stock.get("LMP-04")!.onHand = 4;
  stock.get("STK-05")!.onHand = 500;
  stock.get("CHR-06")!.onHand = 3;
}
