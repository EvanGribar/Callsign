import assert from "node:assert/strict";
import { test } from "node:test";
import { HARD_TASKS } from "../tasks/hard.mjs";
import { locationFor, registeredLocations, transformSource, uniqueConventionalCode } from "../lib/workspace.mjs";
import { candidateSites } from "../lib/validate.mjs";

test("hard tasks target distinct registered locations, named by function", () => {
  assert.ok(HARD_TASKS.length >= 6);
  const keys = HARD_TASKS.map((t) => `${t.target.file}|${t.target.symbol}`);
  assert.equal(new Set(keys).size, keys.length);
  for (const t of HARD_TASKS) {
    assert.equal(t.suite, "hard");
    assert.ok(t.target.symbol, `${t.id} needs target.symbol: its message is shared`);
    assert.ok(locationFor(t.target, "hard").code.startsWith("SHOP-"));
  }
});

test("every hard task's message is thrown from several places (that is what makes them hard)", () => {
  const all = registeredLocations("hard");
  for (const t of HARD_TASKS) {
    assert.ok(all.filter((l) => l.message === t.target.message).length >= 2, `${t.id}: message is unique`);
  }
});

test("the hard registry is a superset of the core registry with the same identifiers", () => {
  const core = new Map(registeredLocations("core").map((l) => [l.code, l]));
  const hard = new Map(registeredLocations("hard").map((l) => [l.code, l]));
  for (const [code, l] of core) assert.equal(hard.get(code)?.message, l.message);
  assert.ok(hard.size > core.size);
});

test("hard notes never name files, functions or error messages", () => {
  const locations = registeredLocations("hard");
  for (const t of HARD_TASKS) {
    assert.ok(!/src\/|\.ts\b/.test(t.note), `${t.id} names a file`);
    for (const l of locations) {
      assert.ok(!t.note.toLowerCase().includes(l.message.toLowerCase()), `${t.id} contains "${l.message}"`);
      if (/[A-Z]/.test(l.symbol)) assert.ok(!t.note.includes(l.symbol), `${t.id} names ${l.symbol}`);
    }
  }
});

test("B2 adds the function name only when a message is shared", () => {
  assert.equal(uniqueConventionalCode("Order not found"), "ORDER_NOT_FOUND");
  assert.equal(uniqueConventionalCode("Invalid webhook payload", "onRefundIssued"), "INVALID_WEBHOOK_PAYLOAD_ON_REFUND_ISSUED");
  const src = `import { identify } from "@callsign/runtime";\nfunction onA() {\n  throw identify(new Error("Shared"), "SHOP-AAAAAAAA");\n}\nfunction onB() {\n  throw identify(new Error("Shared"), "SHOP-BBBBBBBB");\n}\n`;
  const out = transformSource(src, "B2", new Set(["Shared"]), "../errors.ts");
  assert.ok(out.includes('"SHARED_ON_A"') && out.includes('"SHARED_ON_B"'));
  assert.ok(out.includes('from "../errors.ts"'));
});

test("candidate counts: a code narrows the hard tasks to one site (two for copied code under B2), the category code to many", () => {
  for (const row of candidateSites(HARD_TASKS, ["A", "B", "B2", "C"])) {
    assert.ok(row.A > 40);
    assert.ok(row.B > 20);
    assert.equal(row.C, 1);
    assert.ok(row.B2 <= 2);
  }
});
