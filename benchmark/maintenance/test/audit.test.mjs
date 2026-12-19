import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { registryIssues } from "../lib/profiles.mjs";

test("registry CI checks stale metadata, retirement and duplicates", () => {
  const site = { file: "a", symbol: "f", message: "x", code: "A" };
  const entry = { ...site, status: "active" };
  assert.deepEqual(registryIssues([site], { A: entry }), []);
  assert.deepEqual(registryIssues([site, site], { A: { ...entry, file: "b" }, B: entry }),
    ["duplicate-code", "orphaned-entry", "stale-entry"]);
  assert.deepEqual(registryIssues([site], { A: { status: "retired" } }), ["retired-code"]);
});

test("profiles replay the same releases and satisfy audited outcomes", () => {
  const { runs, events } = JSON.parse(readFileSync(new URL("../results/results.json", import.meta.url)));
  const expected = {
    "callsign-ci": [0, 0, 0, 0], "callsign-careful": [0, 0, 0, 0],
    "manual-careful": [25, 0, 0, 0], "manual-registry": [25, 0, 0, 0],
    "manual-lint": [18, 7, 0, 1], "manual-none": [11, 11, 4, 1],
  };
  for (const [name, outcome] of Object.entries(expected)) {
    const { steps, releases, reusedCodes } = runs[name];
    assert.deepEqual(steps.map(s => s.event), events.filter(e => !e.version).map(e => e.id));
    assert.deepEqual(releases.map(r => r.version), ["1.0.0", "1.1.0", "1.2.0"]);
    assert.ok(releases.every(r => !r.blocked));
    assert.ok(steps.every(s => s.ciPassed !== false && s.editKinds.length === s.manualEdits));
    assert.deepEqual([steps.reduce((n, s) => n + s.manualEdits, 0), releases.at(-1).drift.total,
      releases.reduce((n, r) => n + r.drift.duplicates, 0), reusedCodes.length], outcome, name);
  }
});
