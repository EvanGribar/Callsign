import test from "node:test";
import assert from "node:assert/strict";
import { median, measure } from "../lib/timing.mjs";
import { dependencyFreeProblems } from "../run.mjs";

test("median handles odd and even lengths", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
});

test("measure returns one result per scenario, in order, for sync and async scenarios", async () => {
  let calls = 0;
  const results = await measure(
    [
      { name: "sync", fn: (n) => { for (let i = 0; i < n; i++) calls++; } },
      { name: "async", fn: async (n) => { for (let i = 0; i < n; i++) await null; } },
    ],
    { rounds: 3, targetMs: 1, warmupRounds: 1 },
  );
  assert.deepEqual(results.map((r) => r.name), ["sync", "async"]);
  for (const r of results) {
    assert.ok(r.nsPerOp > 0 && Number.isFinite(r.nsPerOp));
    assert.ok(r.minNsPerOp <= r.nsPerOp);
  }
  assert.ok(calls > 0);
});

test("the built runtime has no dependencies and imports only its own files", () => {
  assert.deepEqual(dependencyFreeProblems(), []);
});
