// End-to-end proof of the Callsign workflow against a production build:
//   1. a request fails in production and the response carries only a safe reference;
//   2. an agent takes that reference to `callsign inspect --json`;
//   3. the result points at the exact source line that threw.
// Run after `next build`: `pnpm e2e`.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const resolveBin = join(root, "node_modules/@callsign/cli/dist/bin.js");
const nextBin = join(root, "node_modules/next/dist/bin/next");

function resolve(...args) {
  try {
    return { code: 0, json: JSON.parse(execFileSync(process.execPath, [resolveBin, ...args, "--json"], { cwd: root }).toString()) };
  } catch (err) {
    return { code: err.status, json: JSON.parse(err.stdout.toString()) };
  }
}

function lineOf(file, code) {
  const lines = readFileSync(join(root, file), "utf8").split("\n");
  return lines.findIndex((l) => l.includes(`"${code}"`)) + 1;
}

async function freePort() {
  return new Promise((res) => {
    const srv = createServer().listen(0, () => {
      const { port } = srv.address();
      srv.close(() => res(port));
    });
  });
}

let server;
let baseUrl;
let logs = "";

before(async () => {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [nextBin, "start", "-p", String(port), "-H", "127.0.0.1"], { cwd: root });
  server.stdout.on("data", (d) => (logs += d));
  server.stderr.on("data", (d) => (logs += d));
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      if ((await fetch(baseUrl)).ok) break;
    } catch {}
    if (Date.now() > deadline) throw new Error(`next start did not become ready:\n${logs}`);
    await new Promise((r) => setTimeout(r, 200));
  }
});

after(() => server?.kill());

test("the project passes callsign check", () => {
  const r = resolve("check");
  assert.equal(r.code, 0, JSON.stringify(r.json.issues));
  assert.equal(r.json.ok, true);
});

test("route handler failure → problem+json reference → inspect → exact source line", async () => {
  const res = await fetch(`${baseUrl}/api/checkout`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ amount: 500, card: "4000000000000077" }),
  });
  assert.equal(res.status, 500);
  assert.equal(res.headers.get("content-type"), "application/problem+json");
  const problem = await res.json();
  assert.match(problem.code, /^SHOP-[0-9A-F]{8}$/);
  assert.match(problem.incidentId, /^[0-9A-Z]{20}$/);
  assert.deepEqual(Object.keys(problem).sort(), ["code", "incidentId", "instance", "status", "title", "type"]);
  assert.ok(!JSON.stringify(problem).includes("Payment provider unavailable"), "internal message must not leak");

  // What an agent does with the reference:
  const inspected = resolve("inspect", problem.code);
  assert.equal(inspected.code, 0);
  assert.equal(inspected.json.status, "active");
  assert.equal(inspected.json.source.file, "lib/payments.ts");
  assert.equal(inspected.json.source.symbol, "processPayment");
  assert.equal(inspected.json.message, "Payment provider unavailable");
  assert.equal(inspected.json.source.line, lineOf("lib/payments.ts", problem.code));

  // The incident id ties the response to the server log line.
  assert.match(logs, new RegExp(`\\[callsign\\] ${problem.code} incident=${problem.incidentId}`));
});

test("custom error classes are identified and can still map to 4xx", async () => {
  const res = await fetch(`${baseUrl}/api/checkout`, {
    method: "POST",
    body: JSON.stringify({ amount: 500, card: "4000000000000002" }),
  });
  assert.equal(res.status, 402);
  const problem = await res.json();
  assert.equal(problem.title, "Payment declined");
  assert.match(problem.code, /^SHOP-[0-9A-F]{8}$/);

  const inspected = resolve("inspect", problem.code);
  assert.equal(inspected.json.kind, "PaymentDeclined");
  assert.equal(inspected.json.message, "Card declined by issuer");
  assert.equal(inspected.json.source.line, lineOf("lib/payments.ts", problem.code));
});

test("unregistered errors get no fabricated code", async () => {
  // JSON.parse throws a SyntaxError that has no throw site in source, so it has no identifier.
  const res = await fetch(`${baseUrl}/api/checkout`, {
    method: "POST",
    body: JSON.stringify({ amount: 500, card: "4242424242424242", metadata: "{not json" }),
  });
  assert.equal(res.status, 500);
  const problem = await res.json();
  assert.equal(problem.code, undefined);
  assert.match(problem.incidentId, /^[0-9A-Z]{20}$/);
});

test("successful requests are untouched", async () => {
  const res = await fetch(`${baseUrl}/api/checkout`, {
    method: "POST",
    body: JSON.stringify({ amount: 500, card: "4242424242424242" }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, charge: { id: "ch_4242_500" } });
});

test("server component failure → error boundary digest carries the code → inspect", async () => {
  const res = await fetch(`${baseUrl}/orders/9999`);
  const html = await res.text();
  const match = /(SHOP-[0-9A-F]{8}):([0-9A-Z]{20})/.exec(html);
  assert.ok(match, "error boundary payload should contain the Callsign digest");
  assert.ok(!html.includes("Order not found in store"), "internal message must not leak");

  const inspected = resolve("inspect", match[1]);
  assert.equal(inspected.json.source.file, "lib/orders.ts");
  assert.equal(inspected.json.source.symbol, "getOrder");
  assert.equal(inspected.json.source.line, lineOf("lib/orders.ts", match[1]));
  assert.match(logs, new RegExp(`\\[callsign\\] ${match[1]} digest=${match[1]}:${match[2]} GET /orders/9999`));
});

test("working pages render normally", async () => {
  const html = await (await fetch(`${baseUrl}/orders/1001`)).text();
  assert.match(html, /Order <!-- -->1001|Order 1001/);
});
