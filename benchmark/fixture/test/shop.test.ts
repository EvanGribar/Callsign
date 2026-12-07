import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { handleRequest } from "../src/app.ts";
import { resetStore } from "../src/db.ts";
import { outbox } from "../src/notifications.ts";
import { taxRateFor } from "../src/tax.ts";

const card = { number: "5555555555554444", expMonth: 12, expYear: 2030 };
const nyc = { name: "Alice Ng", line1: "350 5th Ave", city: "New York", postalCode: "10001", country: "US", region: "US-NY" };

function call(method: "GET" | "POST", path: string, token?: string, body?: unknown) {
  return handleRequest({ method, path, headers: token ? { authorization: `Bearer ${token}` } : {}, body });
}

beforeEach(() => resetStore());

test("prices a cart", () => {
  const res = call("POST", "/api/cart/price", undefined, { items: [{ sku: "MUG-01", quantity: 2 }] });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { lines: [{ sku: "MUG-01", quantity: 2, unitCents: 1800 }], subtotalCents: 3600, weightGrams: 700 });
});

test("merges duplicate cart lines", () => {
  const res = call("POST", "/api/cart/price", undefined, { items: [{ sku: "mug-01", quantity: 1 }, { sku: "MUG-01", quantity: 2 }] });
  assert.equal((res.body as any).subtotalCents, 5400);
});

test("rejects an empty cart and invalid quantities", () => {
  assert.equal(call("POST", "/api/cart/price", undefined, { items: [] }).status, 500);
  assert.equal(call("POST", "/api/cart/price", undefined, { items: [{ sku: "MUG-01", quantity: 0 }] }).status, 500);
});

test("errors are returned as problem details without internal messages", () => {
  const res = call("POST", "/api/cart/price", undefined, { items: [] });
  assert.equal(res.headers["content-type"], "application/problem+json");
  const body = res.body as Record<string, unknown>;
  assert.equal(body.title, "Internal Server Error");
  assert.ok(!JSON.stringify(body).includes("empty"));
});

test("returns the signed-in user", () => {
  const res = call("GET", "/api/me", "tok_alice");
  assert.equal(res.status, 200);
  assert.equal((res.body as any).email, "alice@example.com");
});

test("requires credentials", () => {
  assert.equal(call("GET", "/api/me").status, 500);
  assert.equal(call("GET", "/api/me", "tok_unknown").status, 500);
});

test("checks out with a coupon and sends a confirmation", () => {
  const res = call("POST", "/api/checkout", "tok_alice", {
    items: [{ sku: "MUG-01", quantity: 2 }],
    coupon: "WELCOME10",
    shipping: nyc,
    card,
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const order = res.body as any;
  assert.equal(order.subtotalCents, 3600);
  assert.equal(order.discountCents, 360);
  assert.equal(order.taxCents, 130);
  assert.equal(order.shippingCents, 749);
  assert.equal(order.totalCents, 4119);
  assert.equal(order.status, "paid");
  assert.equal(outbox.length, 1);
  assert.match(outbox[0]!.body, /ord_1001/);
});

test("customers can read their own orders but not others'", () => {
  const order = call("POST", "/api/checkout", "tok_alice", { items: [{ sku: "MUG-01", quantity: 1 }], shipping: nyc, card }).body as any;
  assert.equal(call("GET", `/api/orders/${order.id}`, "tok_alice").status, 200);
  assert.equal(call("GET", `/api/orders/${order.id}`, "tok_carol").status, 200);
  assert.equal(call("GET", `/api/orders/${order.id}`, "tok_bob").status, 500);
});

test("admins can issue a partial refund", () => {
  const order = call("POST", "/api/checkout", "tok_alice", { items: [{ sku: "MUG-01", quantity: 2 }], shipping: nyc, card }).body as any;
  const res = call("POST", `/api/orders/${order.id}/refund`, "tok_carol", { amountCents: 500 });
  assert.equal(res.status, 200);
  assert.equal((res.body as any).refundedCents, 500);
});

test("customers cannot issue refunds", () => {
  const order = call("POST", "/api/checkout", "tok_alice", { items: [{ sku: "MUG-01", quantity: 1 }], shipping: nyc, card }).body as any;
  assert.equal(call("POST", `/api/orders/${order.id}/refund`, "tok_alice", { amountCents: 100 }).status, 500);
});

test("quotes shipping", () => {
  const quote = (address: unknown, weightGrams: number, subtotalCents = 0) =>
    (call("POST", "/api/shipping/quote", undefined, { address, weightGrams, subtotalCents }).body as any).shippingCents;
  assert.equal(quote(nyc, 350), 749);
  assert.equal(quote(nyc, 350, 8000), 0);
  assert.equal(quote({ ...nyc, country: "DE", postalCode: "10117", region: undefined }, 350), 1399);
});

test("reports available inventory", () => {
  assert.deepEqual(call("GET", "/api/inventory/MUG-01").body, { sku: "MUG-01", available: 40 });
});

test("tax rates", () => {
  assert.equal(taxRateFor("DE"), 1900);
  assert.equal(taxRateFor("US-OR"), 0);
});

test("unknown routes return 404", () => {
  assert.equal(call("GET", "/api/nope").status, 404);
});
