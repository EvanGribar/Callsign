import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packageNamespace, sourceFile, writeProject } from "../lib/generate.mjs";
import { median, runCli } from "../lib/measure.mjs";

test("the generator is deterministic and counts provable locations", () => {
  const a = sourceFile(3, 10);
  const b = sourceFile(3, 10);
  assert.equal(a.text, b.text);
  assert.ok(a.provable >= 8 && a.provable <= 10);
});

test("a generated project is scanned with the expected number of locations", () => {
  const root = mkdtempSync(join(tmpdir(), "callsign-scale-test-"));
  try {
    const p = writeProject(root, { sites: 100 });
    assert.equal(p.files, 10);
    const r = runCli(root, ["scan", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).errorLocations, p.provable);
    assert.ok(r.rssMb > 0 && r.ms > 0, "reports time and memory");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("median", () => assert.equal(median([5, 1, 3]), 3));

test("every package of a large monorepo gets its own namespace", () => {
  const seen = new Set();
  for (let i = 0; i < 1500; i++) seen.add(packageNamespace(i));
  assert.equal(seen.size, 1500);
  assert.equal(packageNamespace(7), "P007");
  assert.equal(packageNamespace(1000), "P1000");
});
