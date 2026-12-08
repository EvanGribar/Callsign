// Unit tests for the maintenance benchmark harness. No model, no network.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { lintErrorCodes } from "../baseline/check-error-codes.mjs";
import { mapSites } from "../lib/measure.mjs";
import { EVENTS, Truth } from "../lib/scenario.mjs";
import { callsign, createProject, scanSites, cliBuilt } from "../lib/workspace.mjs";
import { FIXTURE_DIR } from "../../lib/workspace.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "callsign-maint-test-"));
const built = cliBuilt();

test("the benchmark's scanner agrees with Callsign's own scan on the fixture", { skip: !built && "run pnpm build" }, () => {
  const dir = tmp();
  try {
    const ws = join(dir, "shop");
    createProject("callsign", ws);
    const ours = scanSites(ws).map((s) => [s.file, s.line, s.symbol, s.message, s.code].join("|")).sort();
    const theirs = callsign(ws, ["scan"], "test").json.sites.map((s) => [s.file, s.line, s.symbol, s.message, s.code].join("|")).sort();
    assert.deepEqual(ours, theirs);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("both forms start with the same 32 error locations, matching the truth", () => {
  const dir = tmp();
  try {
    const truth = Truth.fromRegistry(JSON.parse(readFileSync(join(FIXTURE_DIR, ".callsign/errors.json"), "utf8")));
    for (const form of ["callsign", "manual"]) {
      const ws = join(dir, form);
      createProject(form, ws);
      assert.equal(mapSites(truth, scanSites(ws)).size, 32);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("seeded code generation is reproducible and differs between seeds", { skip: !built && "run pnpm build" }, () => {
  const dir = tmp();
  try {
    const codes = [];
    for (const [i, seed] of ["a", "a", "b"].entries()) {
      const ws = join(dir, `p${i}`);
      createProject("callsign", ws);
      EVENTS.find((e) => e.id === "E01").apply(ws, {});
      const r = callsign(ws, ["generate"], seed);
      codes.push(r.json.assigned[0].code);
    }
    assert.equal(codes[0], codes[1]);
    assert.notEqual(codes[0], codes[2]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every event applies to both forms", () => {
  const dir = tmp();
  try {
    for (const form of ["callsign", "manual"]) {
      const ws = join(dir, form);
      createProject(form, ws);
      const state = {};
      for (const e of EVENTS) {
        if (e.kind === "release") continue;
        if (e.branches) for (const b of e.branches) b.apply(ws);
        else e.apply(ws, state);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the homemade lint reports each kind of problem", () => {
  const dir = tmp();
  try {
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src/a.ts"), [
      'export function f() {',
      '  if (1) throw coded(new Error("A"), "A_CODE");',
      '  if (2) throw coded(new Error("A"), "A_CODE");',
      '  if (3) throw new Error("B");',
      '  if (4) throw coded(new Error("C"), "C_CODE");',
      '}',
    ].join("\n"));
    writeFileSync(join(dir, "error-codes.json"), JSON.stringify({ A_CODE: { status: "active" }, GONE: { status: "active" }, OLD: { status: "retired" } }));
    const types = lintErrorCodes(dir).map((i) => i.type).sort();
    assert.deepEqual(types, ["duplicate-code", "missing-code", "not-in-catalog", "unused-catalog-entry"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
