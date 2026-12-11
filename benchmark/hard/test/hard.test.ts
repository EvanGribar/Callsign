import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { handleRequest } from "../src/app.ts";
import { resetStore } from "../src/db.ts";
import { tierFor as tierV1, volumeDiscountCents as discountV1 } from "../src/pricing/volume-v1.ts";

function post(path: string, body: unknown) {
  return handleRequest({ method: "POST", path, headers: {}, body });
}

beforeEach(() => resetStore());

test("accepts a shipment delivered webhook", () => {
  const res = post("/api/webhooks/partner", { type: "shipment.delivered", payload: { orderId: "ord_1001", deliveredAt: "2026-11-05T10:30:00Z" } });
  assert.equal(res.status, 200);
});

test("accepts a coupon retired webhook", () => {
  assert.equal(post("/api/webhooks/partner", { type: "coupon.retired", payload: { code: "oldpromo" } }).status, 200);
});

test("rejects an unknown webhook type and a missing payload", () => {
  assert.equal(post("/api/webhooks/partner", { type: "nope", payload: {} }).status, 500);
  assert.equal(post("/api/webhooks/partner", { type: "coupon.retired" }).status, 500);
});

test("prices a volume order", () => {
  const res = post("/api/cart/volume-price", { sku: "MUG-01", quantity: 10 });
  assert.equal(res.status, 200);
  assert.equal((res.body as any).tier, "bulk");
});

test("v1 pricing is unchanged until the migration finishes", () => {
  assert.equal(tierV1(12), "bulk");
  assert.equal(discountV1(1000, 12), 600);
  assert.throws(() => tierV1(0));
});
