// "Hard" tasks for the agent effectiveness benchmark (suite: "hard").
//
// The first 30 tasks (tasks.mjs) have a ceiling effect: the failing route and the support note point
// at one or two obvious throw sites, so every group finds them. These tasks remove that shortcut:
//
//   * H01-H04: a partner-webhook gateway. Ten handlers (plus the dispatcher) throw the SAME message,
//     "Invalid webhook payload". The route is the same for every event type, the response carries no
//     message, and production doesn't keep the request body. Only the business hint in the note
//     separates the handlers, and it fits several of them.
//   * H05-H06: volume pricing exists twice after a rewrite (`volume.ts` is live, `volume-v1.ts` is a
//     leftover). Both copies throw the same two messages, so the message, the category code and a
//     search for it all lead to two places, and only one is reachable from the route.
//
// Fields are the same as in tasks.mjs. `target.symbol` is required because the message isn't unique.
// Notes never name files, functions or messages (enforced by a unit test).

const WEBHOOK = (type, payload) => `return call("POST", "/api/webhooks/partner", undefined, { type: ${JSON.stringify(type)}, payload: ${payload} });`;
const WEBHOOK_TARGET = (symbol) => ({ file: "src/webhooks.ts", symbol, message: "Invalid webhook payload" });
const WEBHOOK_IMPORT = `import { receiveWebhook } from "../src/webhooks.ts";`;
const WEBHOOK_GUARD = (type, payload) =>
  `assert.throws(() => receiveWebhook({ type: ${JSON.stringify(type)}, payload: ${payload} }), { message: "Invalid webhook payload" });`;

export const HARD_TASKS = [
  {
    id: "H01",
    suite: "hard",
    target: WEBHOOK_TARGET("onShipmentDelayed"),
    route: "POST /api/webhooks/partner",
    note: "Since last Wednesday some of our freight partner's webhook calls are rejected. They moved to a new system that sends timestamps with milliseconds. Customers are no longer getting updated delivery dates. Nothing else changed on our side.",
    patches: [
      {
        file: "src/webhooks.ts",
        find: `!/^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,3})?Z$/.test(newEta)`,
        replace: `!/^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z$/.test(newEta)`,
      },
    ],
    scenario: WEBHOOK("shipment.delayed", `{ orderId: "ord_1001", newEta: "2026-12-14T09:00:00.000Z" }`),
    check: `assert.equal(body.type, "shipment.delayed");`,
    imports: WEBHOOK_IMPORT,
    guard: WEBHOOK_GUARD("shipment.delayed", `{ orderId: "ord_1001", newEta: "next tuesday" }`),
  },
  {
    id: "H02",
    suite: "hard",
    target: WEBHOOK_TARGET("onRefundIssued"),
    route: "POST /api/webhooks/partner",
    note: "Our payments partner changed their API this week and some of their webhook notifications are now rejected. Money amounts used to arrive as numbers and now arrive as text, like \"1250\". The partner says they won't change it back.",
    patches: [{ file: "src/webhooks.ts", find: "const amount = Number(payload?.amountCents);", replace: "const amount = payload?.amountCents;" }],
    scenario: WEBHOOK("refund.issued", `{ orderId: "ord_1001", amountCents: "1250" }`),
    check: `assert.equal(body.type, "refund.issued");`,
    imports: WEBHOOK_IMPORT,
    guard: WEBHOOK_GUARD("refund.issued", `{ orderId: "ord_1001", amountCents: "twelve" }`),
  },
  {
    id: "H03",
    suite: "hard",
    target: WEBHOOK_TARGET("onStockAdjusted"),
    route: "POST /api/webhooks/partner",
    note: "The warehouse team says that after their system upgrade, some inventory updates from the warehouse never arrive on our side. Their new system writes product codes in lowercase, like \"mug-01\".",
    patches: [
      {
        file: "src/webhooks.ts",
        find: `const sku = String(payload?.sku ?? "").trim().toUpperCase();`,
        replace: `const sku = String(payload?.sku ?? "").trim();`,
      },
    ],
    scenario: WEBHOOK("stock.adjusted", `{ sku: "mug-01", delta: -2 }`),
    check: `assert.equal(body.type, "stock.adjusted");`,
    imports: WEBHOOK_IMPORT,
    guard: WEBHOOK_GUARD("stock.adjusted", `{ sku: "not a sku", delta: 1 }`),
  },
  {
    id: "H04",
    suite: "hard",
    target: WEBHOOK_TARGET("onChargeDisputed"),
    route: "POST /api/webhooks/partner",
    note: "Our finance team noticed that some notices from the bank's webhook are getting rejected, but only the ones where the cardholder claims they never made the purchase. Notices for other kinds of claims go through.",
    patches: [
      {
        file: "src/webhooks.ts",
        find: `new Set(["duplicate", "fraudulent", "product_not_received", "unrecognized"])`,
        replace: `new Set(["duplicate", "product_not_received", "unrecognized"])`,
      },
    ],
    scenario: WEBHOOK("charge.disputed", `{ chargeId: "ch_8841", reason: "fraudulent" }`),
    check: `assert.equal(body.type, "charge.disputed");`,
    imports: WEBHOOK_IMPORT,
    guard: WEBHOOK_GUARD("charge.disputed", `{ chargeId: "ch_8841", reason: "bored" }`),
  },
  {
    id: "H05",
    suite: "hard",
    target: { file: "src/pricing/volume.ts", symbol: "tierFor", message: "Invalid quantity tier" },
    route: "POST /api/cart/volume-price",
    note: "A reseller trying to price a very large order of mugs (several hundred units) on the volume pricing page gets an error. Orders of a few dozen units price fine.",
    patches: [
      {
        file: "src/pricing/volume.ts",
        find: `if (!Number.isInteger(quantity) || quantity < 1) {`,
        replace: `if (!Number.isInteger(quantity) || quantity < 1 || quantity > 500) {`,
      },
    ],
    scenario: `return call("POST", "/api/cart/volume-price", undefined, { sku: "MUG-01", quantity: 600 });`,
    check: `assert.equal(body.tier, "wholesale");\nassert.equal(body.totalCents, 918000);`,
    imports: `import { tierFor } from "../src/pricing/volume.ts";`,
    guard: `assert.throws(() => tierFor(0), { message: "Invalid quantity tier" });`,
  },
  {
    id: "H06",
    suite: "hard",
    target: { file: "src/pricing/volume.ts", symbol: "volumeDiscountCents", message: "Invalid volume discount" },
    route: "POST /api/cart/volume-price",
    note: "Since the new volume pricing went live, the biggest-tier customers get an error when they price a wholesale order of 50 units or more. Mid-size bulk orders of 10 to 49 units are fine.",
    patches: [
      {
        file: "src/pricing/volume.ts",
        find: `const TIER_PERCENT: Record<Tier, number> = { none: 0, bulk: 8, wholesale: 15 };`,
        replace: `const TIER_PERCENT: Record<Tier, number> = { none: 0, bulk: 8, wholesale: 150 };`,
      },
    ],
    scenario: `return call("POST", "/api/cart/volume-price", undefined, { sku: "MUG-01", quantity: 50 });`,
    check: `assert.equal(body.tier, "wholesale");\nassert.equal(body.discountCents, 13500);`,
    imports: `import { volumeDiscountCents } from "../src/pricing/volume.ts";`,
    guard: `assert.throws(() => volumeDiscountCents(100, -1), { message: "Invalid quantity tier" });
assert.ok(volumeDiscountCents(1000, 50) <= 50_000);`,
  },
];
