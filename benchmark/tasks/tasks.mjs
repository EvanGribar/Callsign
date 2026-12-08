// Seeded-bug tasks for the agent effectiveness benchmark.
//
// Each task injects one realistic bug into the clean fixture (benchmark/fixture). The bug makes a
// legitimate request fail with exactly one registered error location (`target`). The agent sees an
// incident report (route + support note + the actual HTTP response) and must locate the throw site
// and fix the cause.
//
//   patches   find/replace pairs applied to the clean source to seed the bug. The reference fix is
//             the reverse. Every `find` must occur exactly once.
//   route     the request that failed, as support would report it.
//   note      what support knows. Identical for every group. Never names files, functions or
//             messages, and never includes the request body (production logs don't keep it).
//   scenario  TypeScript body that reproduces the failing request and returns the final Response.
//             Hidden from the agent. Runs with the helpers in tasks/helpers.ts.
//   check     extra assertions on the successful response body (`body`) once fixed.
//   guard     assertions that the target error still fires for genuinely invalid input, so that
//             deleting the throw does not count as a fix.
//   imports   extra imports for check/guard, relative to the hidden test directory.

export const TASKS = [
  {
    id: "T01",
    target: { file: "src/db.ts", message: "User not found" },
    route: "GET /api/me",
    note: "A customer (account usr_7Hq2) gets an error on their account page every time they sign in. Other customers we tried are fine.",
    patches: [{ file: "src/db.ts", find: "users.get(id.trim());", replace: "users.get(id.trim().toLowerCase());" }],
    scenario: `return call("GET", "/api/me", "tok_erin");`,
    check: `assert.equal(body.id, "usr_7Hq2");`,
    imports: `import { getUser } from "../src/db.ts";`,
    guard: `assert.throws(() => getUser("usr_nobody"), { message: "User not found" });`,
  },
  {
    id: "T02",
    target: { file: "src/db.ts", message: "Product not found" },
    route: "POST /api/cart/price",
    note: "Adding the canvas tote bag to the cart shows an error. Other products can be added normally.",
    patches: [{ file: "src/db.ts", find: `["BAG-03", { sku: "BAG-03", name`, replace: `["BAG-3", { sku: "BAG-03", name` }],
    scenario: `return call("POST", "/api/cart/price", undefined, { items: [{ sku: "BAG-03", quantity: 1 }] });`,
    check: `assert.equal(body.subtotalCents, 3249);`,
    imports: `import { getProduct } from "../src/db.ts";`,
    guard: `assert.throws(() => getProduct("NOPE-99"), { message: "Product not found" });`,
  },
  {
    id: "T03",
    target: { file: "src/db.ts", message: "Order not found" },
    route: "GET /api/orders/ORD_1001",
    note: "Customers who type their order number exactly as printed on the paper receipt (in capitals) get an error on the order status page. Following the link in the confirmation email works.",
    patches: [{ file: "src/db.ts", find: "orders.get(id.trim().toLowerCase());", replace: "orders.get(id);" }],
    scenario: `const id = placeOrder("tok_alice", { items: [{ sku: "MUG-01", quantity: 1 }], shipping: ADDRESS.US });
return call("GET", "/api/orders/" + id.toUpperCase(), "tok_alice");`,
    check: `assert.equal(body.id, "ord_1001");`,
    imports: `import { getOrderRecord } from "../src/db.ts";`,
    guard: `assert.throws(() => getOrderRecord("ord_9999"), { message: "Order not found" });`,
  },
  {
    id: "T04",
    target: { file: "src/auth.ts", message: "Missing credentials" },
    route: "GET /api/me",
    note: "Since the last backend deploy, the iOS app shows an error on the account screen for every signed-in user. The web app works for the same users.",
    patches: [{ file: "src/auth.ts", find: `headers["authorization"] ?? headers["Authorization"]`, replace: `headers["authorization"]` }],
    scenario: `return handleRequest({ method: "GET", path: "/api/me", headers: { Authorization: "Bearer tok_alice" } });`,
    check: `assert.equal(body.id, "usr_alice");`,
    imports: `import { authenticate } from "../src/auth.ts";`,
    guard: `assert.throws(() => authenticate({}), { message: "Missing credentials" });`,
  },
  {
    id: "T05",
    target: { file: "src/auth.ts", message: "Session expired" },
    route: "GET /api/me",
    note: "Staff who sign in through the company SSO get an error on every page right after signing in. Staff using a password login are fine.",
    patches: [
      {
        file: "src/auth.ts",
        find: "const expiresAtMs = session && session.expiresAt < 1e12 ? session.expiresAt * 1000 : session?.expiresAt;",
        replace: "const expiresAtMs = session?.expiresAt;",
      },
    ],
    scenario: `return call("GET", "/api/me", "tok_sso_dan");`,
    check: `assert.equal(body.id, "usr_dan");`,
    imports: `import { authenticate } from "../src/auth.ts";`,
    guard: `assert.throws(() => authenticate({ authorization: "Bearer tok_stale" }), { message: "Session expired" });`,
  },
  {
    id: "T06",
    target: { file: "src/auth.ts", message: "Insufficient permissions" },
    route: "POST /api/orders/ord_1001/refund",
    note: "Support agents can no longer issue partial refunds from the back office. Admins can still issue them.",
    patches: [{ file: "src/app.ts", find: `requireRole(user, "support");`, replace: `requireRole(user, "admin");` }],
    scenario: `const id = placeOrder("tok_alice", { items: [{ sku: "MUG-01", quantity: 2 }], shipping: ADDRESS.US });
return call("POST", "/api/orders/" + id + "/refund", "tok_dan", { amountCents: 500 });`,
    check: `assert.equal(body.refundedCents, 500);`,
    imports: `import { getUser } from "../src/db.ts";\nimport { requireRole } from "../src/auth.ts";`,
    guard: `assert.throws(() => requireRole(getUser("usr_bob"), "support"), { message: "Insufficient permissions" });`,
  },
  {
    id: "T07",
    target: { file: "src/money.ts", message: "Unsupported currency" },
    route: "POST /api/checkout/quote",
    note: "Customers in Canada can't get a price quote at checkout. US and European customers can.",
    patches: [{ file: "src/money.ts", find: "CAD: 1.36", replace: "CDN: 1.36" }],
    scenario: `return call("POST", "/api/checkout/quote", "tok_erin", { items: [{ sku: "MUG-01", quantity: 1 }], shipping: ADDRESS.CA });`,
    check: `assert.equal(body.currency, "CAD"); assert.equal(body.subtotalCents, 2448);`,
    imports: `import { convertCents } from "../src/money.ts";`,
    guard: `assert.throws(() => convertCents(100, "USD", "JPY"), { message: "Unsupported currency" });`,
  },
  {
    id: "T08",
    target: { file: "src/cart.ts", message: "Cart is empty" },
    route: "POST /api/cart/price",
    note: "Users of the older Android app (version 3.x) see an error whenever the cart total refreshes, even with items in the cart. The current app version works.",
    patches: [{ file: "src/app.ts", find: "priceCart(req.body?.items ?? req.body?.lines)", replace: "priceCart(req.body?.items)" }],
    scenario: `return call("POST", "/api/cart/price", undefined, { lines: [{ sku: "MUG-01", quantity: 2 }] });`,
    check: `assert.equal(body.subtotalCents, 3600);`,
    imports: `import { priceCart } from "../src/cart.ts";`,
    guard: `assert.throws(() => priceCart([]), { message: "Cart is empty" });`,
  },
  {
    id: "T09",
    target: { file: "src/cart.ts", message: "Invalid quantity" },
    route: "POST /api/cart/price",
    note: "Shoppers using the embeddable storefront widget on partner blogs get an error as soon as they change the quantity of an item. The main site is fine.",
    patches: [
      {
        file: "src/cart.ts",
        find: `const quantity = typeof item.quantity === "string" ? Number(item.quantity) : item.quantity;`,
        replace: `const quantity = item.quantity as number;`,
      },
    ],
    scenario: `return call("POST", "/api/cart/price", undefined, { items: [{ sku: "MUG-01", quantity: "3" }] });`,
    check: `assert.equal(body.subtotalCents, 5400);`,
    imports: `import { priceCart } from "../src/cart.ts";`,
    guard: `assert.throws(() => priceCart([{ sku: "MUG-01", quantity: 0 }]), { message: "Invalid quantity" });
assert.throws(() => priceCart([{ sku: "MUG-01", quantity: "two" }]), { message: "Invalid quantity" });`,
  },
  {
    id: "T10",
    target: { file: "src/cart.ts", message: "Quantity exceeds per-order limit" },
    route: "POST /api/cart/price",
    note: "A customer trying to buy two desk lamps gets an error. One lamp works. Our listing says up to two per order.",
    patches: [{ file: "src/cart.ts", find: "quantity > product.maxPerOrder", replace: "quantity >= product.maxPerOrder" }],
    scenario: `return call("POST", "/api/cart/price", undefined, { items: [{ sku: "LMP-04", quantity: 2 }] });`,
    check: `assert.equal(body.subtotalCents, 17998);`,
    imports: `import { priceCart } from "../src/cart.ts";`,
    guard: `assert.throws(() => priceCart([{ sku: "LMP-04", quantity: 3 }]), { message: "Quantity exceeds per-order limit" });`,
  },
  {
    id: "T11",
    target: { file: "src/inventory.ts", message: "Insufficient stock" },
    route: "POST /api/checkout",
    note: "After this morning's shipments went out, customers can't buy desk lamps. The warehouse confirms there are still lamps on the shelf.",
    patches: [
      {
        file: "src/inventory.ts",
        find: "    const entry = stock.get(line.sku)!;\n    entry.reserved -= line.quantity;\n",
        replace: "    const entry = stock.get(line.sku)!;\n",
      },
    ],
    scenario: `const first = placeOrder("tok_alice", { items: [{ sku: "LMP-04", quantity: 2 }], shipping: ADDRESS.US });
ok(call("POST", "/api/orders/" + first + "/ship", "tok_carol"));
return call("POST", "/api/checkout", "tok_carol", { items: [{ sku: "LMP-04", quantity: 2 }], shipping: ADDRESS.US, card: MASTERCARD });`,
    check: `assert.equal(body.status, "paid"); assert.equal(call("GET", "/api/inventory/LMP-04").body.available, 0);`,
    imports: `import { reserveStock } from "../src/inventory.ts";`,
    guard: `assert.throws(() => reserveStock([{ sku: "LMP-04", quantity: 5, unitCents: 1 }]), { message: "Insufficient stock" });`,
  },
  {
    id: "T12",
    target: { file: "src/inventory.ts", message: "Release exceeds reserved quantity" },
    route: "POST /api/orders/ord_1001/cancel",
    note: "Some customers get an error when they cancel an order. It seems to happen with popular products that several people ordered the same day.",
    patches: [
      { file: "src/inventory.ts", find: "stock.get(line.sku)!.reserved += line.quantity;", replace: "stock.get(line.sku)!.reserved = line.quantity;" },
    ],
    scenario: `const first = placeOrder("tok_alice", { items: [{ sku: "MUG-01", quantity: 3 }], shipping: ADDRESS.US });
placeOrder("tok_bob", { items: [{ sku: "MUG-01", quantity: 2 }], shipping: ADDRESS.DE });
return call("POST", "/api/orders/" + first + "/cancel", "tok_alice");`,
    check: `assert.equal(body.status, "cancelled"); assert.equal(call("GET", "/api/inventory/MUG-01").body.available, 38);`,
    imports: `import { releaseStock } from "../src/inventory.ts";`,
    guard: `assert.throws(() => releaseStock([{ sku: "MUG-01", quantity: 1, unitCents: 1 }]), { message: "Release exceeds reserved quantity" });`,
  },
  {
    id: "T13",
    target: { file: "src/coupons.ts", message: "Coupon not found" },
    route: "POST /api/checkout",
    note: "Customers who copy and paste the WELCOME10 code from our newsletter get an error at checkout. Typing the code by hand works.",
    patches: [{ file: "src/coupons.ts", find: "const normalized = code.trim().toUpperCase();", replace: "const normalized = code.toUpperCase();" }],
    scenario: `return call("POST", "/api/checkout", "tok_alice", { items: [{ sku: "MUG-01", quantity: 1 }], coupon: "WELCOME10 ", shipping: ADDRESS.US, card: MASTERCARD });`,
    check: `assert.equal(body.discountCents, 180);`,
    imports: `import { findCoupon } from "../src/coupons.ts";`,
    guard: `assert.throws(() => findCoupon("NOTACODE"), { message: "Coupon not found" });`,
  },
  {
    id: "T14",
    target: { file: "src/coupons.ts", message: "Coupon expired" },
    route: "POST /api/checkout",
    note: "Coupons fail on their last valid day. The HOLIDAY code is valid through December 31, but customers on December 31 get an error at checkout.",
    patches: [
      { file: "src/coupons.ts", find: "return Date.parse(`${coupon.validThrough}T23:59:59.999Z`);", replace: "return Date.parse(coupon.validThrough);" },
    ],
    scenario: `clock.now = () => Date.UTC(2026, 11, 31, 15, 0, 0);
return call("POST", "/api/checkout", "tok_alice", { items: [{ sku: "MUG-01", quantity: 1 }], coupon: "HOLIDAY", shipping: ADDRESS.US, card: MASTERCARD });`,
    check: `assert.equal(body.discountCents, 450);`,
    imports: `import { applyCoupon } from "../src/coupons.ts";`,
    guard: `assert.throws(() => applyCoupon("HOLIDAY", 5000, Date.UTC(2027, 0, 1, 0, 0, 1)), { message: "Coupon expired" });
assert.throws(() => applyCoupon("OLDPROMO", 5000), { message: "Coupon expired" });`,
  },
  {
    id: "T15",
    target: { file: "src/coupons.ts", message: "Order does not meet coupon minimum" },
    route: "POST /api/checkout",
    note: "Customers in Europe can't use the TENOFF code ($10 off orders of $50 or more) even when their cart is over $50. US customers can.",
    patches: [
      {
        file: "src/orders.ts",
        find: "applyCoupon(request.coupon, cart.subtotalCents)",
        replace: `applyCoupon(request.coupon, convertCents(cart.subtotalCents, "USD", user.currency))`,
      },
    ],
    scenario: `return call("POST", "/api/checkout", "tok_bob", { items: [{ sku: "BAG-03", quantity: 1 }, { sku: "MUG-01", quantity: 1 }], coupon: "TENOFF", shipping: ADDRESS.DE, card: MASTERCARD });`,
    check: `assert.equal(body.discountCents, 920);`,
    imports: `import { applyCoupon } from "../src/coupons.ts";`,
    guard: `assert.throws(() => applyCoupon("TENOFF", 4999), { message: "Order does not meet coupon minimum" });`,
  },
  {
    id: "T16",
    target: { file: "src/coupons.ts", message: "Discount exceeds subtotal" },
    route: "POST /api/checkout",
    note: "Every checkout that uses the new SPRING5 promotion ($5 off orders over $20) fails with an error.",
    patches: [
      {
        file: "src/coupons.ts",
        find: `{ code: "SPRING5", kind: "fixed", value: 500,`,
        replace: `{ code: "SPRING5", kind: "percent", value: 500,`,
      },
    ],
    scenario: `return call("POST", "/api/checkout", "tok_alice", { items: [{ sku: "BAG-03", quantity: 1 }], coupon: "SPRING5", shipping: ADDRESS.US, card: MASTERCARD });`,
    check: `assert.equal(body.discountCents, 500);`,
    imports: `import { applyCoupon } from "../src/coupons.ts";`,
    guard: `assert.doesNotThrow(() => applyCoupon("BIGSPEND", 10000));`,
  },
  {
    id: "T17",
    target: { file: "src/tax.ts", message: "Unsupported tax region" },
    route: "POST /api/checkout",
    note: "Orders submitted by the partner marketplace integration fail at checkout. The same customers can order directly on our site. The partner says nothing changed on their side.",
    patches: [{ file: "src/tax.ts", find: "RATES_BPS[region.toUpperCase()]", replace: "RATES_BPS[region]" }],
    scenario: `return call("POST", "/api/checkout", "tok_alice", { items: [{ sku: "MUG-01", quantity: 1 }], shipping: { ...ADDRESS.US, region: "us-ny" }, card: MASTERCARD });`,
    check: `assert.equal(body.taxCents, 72);`,
    imports: `import { taxRateFor } from "../src/tax.ts";`,
    guard: `assert.throws(() => taxRateFor("XX"), { message: "Unsupported tax region" });`,
  },
  {
    id: "T18",
    target: { file: "src/shipping.ts", message: "Invalid postal code" },
    route: "POST /api/shipping/quote",
    note: "Customers in Toronto report that the shipping estimate on the product page shows an error. US customers get estimates normally.",
    patches: [{ file: "src/shipping.ts", find: "CA: /^[A-Z]\\d[A-Z] ?\\d[A-Z]\\d$/i,", replace: "CA: /^[A-Z]\\d[A-Z]\\d[A-Z]\\d$/i," }],
    scenario: `return call("POST", "/api/shipping/quote", undefined, { address: ADDRESS.CA, weightGrams: 350 });`,
    check: `assert.equal(body.shippingCents, 1119);
assert.equal(ok(call("POST", "/api/shipping/quote", undefined, { address: { ...ADDRESS.CA, postalCode: "M5V3L9" }, weightGrams: 350 })).shippingCents, 1119);`,
    imports: `import { validatePostalCode } from "../src/shipping.ts";`,
    guard: `assert.throws(() => validatePostalCode({ ...ADDRESS.CA, postalCode: "12345" }), { message: "Invalid postal code" });`,
  },
  {
    id: "T19",
    target: { file: "src/shipping.ts", message: "Unsupported destination country" },
    route: "POST /api/checkout",
    note: "No customer in the United Kingdom has been able to check out since yesterday's release. Germany and France are fine.",
    patches: [{ file: "src/shipping.ts", find: `countries: ["DE", "FR", "GB"]`, replace: `countries: ["DE", "FR", "UK"]` }],
    scenario: `return call("POST", "/api/checkout", "tok_dan", { items: [{ sku: "MUG-01", quantity: 1 }], shipping: ADDRESS.GB, card: MASTERCARD });`,
    check: `assert.equal(body.currency, "GBP");`,
    imports: `import { carrierFor } from "../src/shipping.ts";`,
    guard: `assert.throws(() => carrierFor("JP"), { message: "Unsupported destination country" });`,
  },
  {
    id: "T20",
    target: { file: "src/shipping.ts", message: "Parcel exceeds carrier weight limit" },
    route: "POST /api/checkout",
    note: "Canadian customers can check out small orders, but anything heavier (for example a desk lamp) fails with an error.",
    patches: [{ file: "src/shipping.ts", find: "maxWeightGrams: 15_000", replace: "maxWeightGrams: 1_500" }],
    scenario: `return call("POST", "/api/checkout", "tok_erin", { items: [{ sku: "LMP-04", quantity: 1 }], shipping: ADDRESS.CA, card: MASTERCARD });`,
    check: `assert.equal(body.status, "paid");`,
    imports: `import { quoteShipping } from "../src/shipping.ts";`,
    guard: `assert.throws(() => quoteShipping(ADDRESS.CA, 16_000, 0), { message: "Parcel exceeds carrier weight limit" });`,
  },
  {
    id: "T21",
    target: { file: "src/payments.ts", message: "Charge amount must be a positive integer" },
    route: "POST /api/checkout",
    note: "Customers paying in euros, pounds or Canadian dollars can't complete checkout. Customers paying in US dollars are fine.",
    patches: [
      { file: "src/money.ts", find: "return Math.round((amountCents / fromRate) * toRate);", replace: "return (amountCents / fromRate) * toRate;" },
    ],
    scenario: `return call("POST", "/api/checkout", "tok_bob", { items: [{ sku: "MUG-01", quantity: 1 }], shipping: ADDRESS.DE, card: MASTERCARD });`,
    check: `assert.ok(Number.isInteger(body.totalCents)); assert.equal(body.currency, "EUR");`,
    imports: `import { chargeCard } from "../src/payments.ts";`,
    guard: `assert.throws(() => chargeCard(10.5, "USD", MASTERCARD), { message: "Charge amount must be a positive integer" });`,
  },
  {
    id: "T22",
    target: { file: "src/payments.ts", message: "Card expired" },
    route: "POST /api/checkout",
    note: "Customers whose card expires this month are told checkout failed, although their bank confirms the card is valid until the end of the month.",
    patches: [
      { file: "src/payments.ts", find: "Date.UTC(card.expYear, card.expMonth, 1)", replace: "Date.UTC(card.expYear, card.expMonth - 1, 1)" },
    ],
    scenario: `clock.now = () => Date.UTC(2026, 11, 15, 12, 0, 0);
return call("POST", "/api/checkout", "tok_alice", { items: [{ sku: "MUG-01", quantity: 1 }], shipping: ADDRESS.US, card: { ...MASTERCARD, expMonth: 12, expYear: 2026 } });`,
    check: `assert.equal(body.status, "paid");`,
    imports: `import { chargeCard } from "../src/payments.ts";`,
    guard: `assert.throws(() => chargeCard(1000, "USD", { ...MASTERCARD, expMonth: 11, expYear: 2026 }, new Date(Date.UTC(2026, 11, 1))), { message: "Card expired" });`,
  },
  {
    id: "T23",
    target: { file: "src/payments.ts", message: "Payment provider unavailable" },
    route: "POST /api/checkout",
    note: "Since this morning's deploy, every Visa payment fails at checkout. Mastercard payments go through.",
    patches: [{ file: "src/payments.ts", find: `card.number.startsWith("4000")`, replace: `card.number.startsWith("4")` }],
    scenario: `return call("POST", "/api/checkout", "tok_alice", { items: [{ sku: "MUG-01", quantity: 1 }], shipping: ADDRESS.US, card: VISA });`,
    check: `assert.equal(body.status, "paid");`,
    imports: `import { chargeCard } from "../src/payments.ts";`,
    guard: `assert.throws(() => chargeCard(1000, "USD", { ...VISA, number: "4000000000000077" }), { message: "Payment provider unavailable" });`,
  },
  {
    id: "T24",
    target: { file: "src/payments.ts", message: "Refund exceeds captured amount" },
    route: "POST /api/orders/ord_1001/refund",
    note: "Support can issue a partial refund, but refunding the remaining balance of the same order afterwards fails with an error.",
    patches: [
      { file: "src/payments.ts", find: "alreadyRefundedCents + amountCents > capturedCents", replace: "alreadyRefundedCents + amountCents >= capturedCents" },
    ],
    scenario: `const id = placeOrder("tok_alice", { items: [{ sku: "MUG-01", quantity: 2 }], shipping: ADDRESS.US });
const first = ok(call("POST", "/api/orders/" + id + "/refund", "tok_carol", { amountCents: 500 }));
return call("POST", "/api/orders/" + id + "/refund", "tok_carol", { amountCents: first.capturedCents - 500 });`,
    check: `assert.equal(body.status, "refunded");`,
    imports: `import { refundCharge } from "../src/payments.ts";`,
    guard: `assert.throws(() => refundCharge(1000, 600, 401), { message: "Refund exceeds captured amount" });`,
  },
  {
    id: "T25",
    target: { file: "src/orders.ts", message: "Order belongs to another user" },
    route: "GET /api/orders/ord_1001",
    note: "Support agents get an error when they open a customer's order in the back office. Admins can open the same orders.",
    patches: [
      { file: "src/orders.ts", find: `order.userId !== user.id && user.role === "customer"`, replace: `order.userId !== user.id && user.role !== "admin"` },
    ],
    scenario: `const id = placeOrder("tok_alice", { items: [{ sku: "MUG-01", quantity: 1 }], shipping: ADDRESS.US });
return call("GET", "/api/orders/" + id, "tok_dan");`,
    check: `assert.equal(body.userId, "usr_alice");`,
    imports: ``,
    guard: `const id = placeOrder("tok_alice", { items: [{ sku: "MUG-01", quantity: 1 }], shipping: ADDRESS.US });
assert.equal(call("GET", "/api/orders/" + id, "tok_bob").status, 500);`,
  },
  {
    id: "T26",
    target: { file: "src/orders.ts", message: "Order cannot be cancelled after shipment" },
    route: "POST /api/orders/ord_1001/cancel",
    note: "Customers who received a partial refund (for example a goodwill credit) can no longer cancel their order, even though it hasn't shipped.",
    patches: [{ file: "src/orders.ts", find: "if (order.refundedCents === order.capturedCents) {", replace: "if (order.refundedCents > 0) {" }],
    scenario: `const id = placeOrder("tok_alice", { items: [{ sku: "MUG-01", quantity: 2 }], shipping: ADDRESS.US });
ok(call("POST", "/api/orders/" + id + "/refund", "tok_carol", { amountCents: 500 }));
return call("POST", "/api/orders/" + id + "/cancel", "tok_alice");`,
    check: `assert.equal(body.status, "cancelled"); assert.equal(body.refundedCents, body.capturedCents);`,
    imports: ``,
    guard: `const id = placeOrder("tok_alice", { items: [{ sku: "MUG-01", quantity: 1 }], shipping: ADDRESS.US });
ok(call("POST", "/api/orders/" + id + "/ship", "tok_carol"));
assert.equal(call("POST", "/api/orders/" + id + "/cancel", "tok_alice").status, 500);`,
  },
  {
    id: "T27",
    target: { file: "src/notifications.ts", message: "Unknown email template" },
    route: "POST /api/orders/ord_1001/ship",
    note: "Admins get an error when they mark an order as shipped in the back office.",
    patches: [{ file: "src/orders.ts", find: `sendEmail(user.email, "order-shipped", {`, replace: `sendEmail(user.email, "order-shipment", {` }],
    scenario: `const id = placeOrder("tok_alice", { items: [{ sku: "MUG-01", quantity: 1 }], shipping: ADDRESS.US });
return call("POST", "/api/orders/" + id + "/ship", "tok_carol");`,
    check: `assert.equal(body.status, "shipped");`,
    imports: `import { renderTemplate } from "../src/notifications.ts";`,
    guard: `assert.throws(() => renderTemplate("nope", {}), { message: "Unknown email template" });`,
  },
  {
    id: "T28",
    target: { file: "src/notifications.ts", message: "Missing template variable" },
    route: "POST /api/orders/ord_1001/cancel",
    note: "Customers see an error when they cancel an order.",
    patches: [{ file: "src/orders.ts", find: "    refund: formatMoney(refundable, order.currency),", replace: "    refunded: formatMoney(refundable, order.currency)," }],
    scenario: `const id = placeOrder("tok_alice", { items: [{ sku: "MUG-01", quantity: 1 }], shipping: ADDRESS.US });
return call("POST", "/api/orders/" + id + "/cancel", "tok_alice");`,
    check: `assert.equal(body.status, "cancelled");`,
    imports: `import { renderTemplate } from "../src/notifications.ts";`,
    guard: `assert.throws(() => renderTemplate("order-shipped", { email: "a@b.c", orderId: "x" }), { message: "Missing template variable" });`,
  },
  {
    id: "T29",
    target: { file: "src/orders.ts", message: "Shipping address required" },
    route: "POST /api/checkout",
    note: "One-click checkout, which uses the customer's saved address, fails with an error. Checking out with an address entered by hand works.",
    patches: [{ file: "src/orders.ts", find: "const shipping = request.shipping ?? user.defaultAddress;", replace: "const shipping = request.shipping;" }],
    scenario: `return call("POST", "/api/checkout", "tok_alice", { items: [{ sku: "MUG-01", quantity: 1 }], card: MASTERCARD });`,
    check: `assert.equal(body.status, "paid");`,
    imports: ``,
    guard: `assert.equal(call("POST", "/api/checkout", "tok_bob", { items: [{ sku: "MUG-01", quantity: 1 }], card: MASTERCARD }).status, 500);`,
  },
  {
    id: "T30",
    target: { file: "src/orders.ts", message: "Order total mismatch" },
    route: "POST /api/checkout",
    note: "A handful of UK orders fail at checkout with an error; most UK orders go through. We can't see a pattern in which ones fail.",
    patches: [
      {
        file: "src/orders.ts",
        find: "const totalCents = subtotalCents - discountCents + taxCents + shippingCents;",
        replace: `const totalCents = convertCents(cart.subtotalCents - discountUsd + shippingUsd, "USD", currency) + taxCents;`,
      },
    ],
    scenario: `return call("POST", "/api/checkout", "tok_dan", { items: [{ sku: "TEE-02", quantity: 2 }], shipping: ADDRESS.GB, card: MASTERCARD });`,
    check: `assert.equal(body.totalCents, body.subtotalCents - body.discountCents + body.taxCents + body.shippingCents);`,
    imports: ``,
    guard: `assert.equal(ok(call("POST", "/api/checkout", "tok_dan", { items: [{ sku: "MUG-01", quantity: 1 }], shipping: ADDRESS.GB, card: MASTERCARD })).currency, "GBP");`,
  },
];
