import { test } from "node:test";
import assert from "node:assert/strict";
import { isLossless, unwrap } from "../lib/accuracy.mjs";
import { classifyThrow, normalizeReason, throwsIn } from "../lib/measure.mjs";
import { mochaJson, nodeTap, parseJsonReport, parseList, vitestJson } from "../lib/reporters.mjs";

const codes = new Set(["APP-1A2B3C", "APP-4D5E6F"]);

test("unwrap removes identify() wrappers, including nested ones", () => {
  const after = 'import { identify } from "@callsign/runtime";\nthrow identify(new Error("a", { cause: identify(new Error("b"), "APP-4D5E6F") }), "APP-1A2B3C");\n';
  assert.equal(unwrap("x.ts", after, codes), 'import { identify } from "@callsign/runtime";\nthrow new Error("a", { cause: new Error("b") });\n');
});

test("unwrap leaves identify() calls with other codes alone", () => {
  const after = 'const { identify } = require("@callsign/runtime");\nthrow identify(new Error("a"), "APP-999999");\n';
  assert.equal(unwrap("x.js", after, codes), after);
});

test("isLossless accepts only wrapper and import changes", () => {
  const before = '"use strict";\nfunction f() {\n  throw new TypeError("bad");\n}\n';
  const good = '"use strict";\nconst { identify } = require("@callsign/runtime");\nfunction f() {\n  throw identify(new TypeError("bad"), "APP-1A2B3C");\n}\n';
  const bad = good.replace('"bad"', '"bad!"');
  assert.equal(isLossless("x.js", before, good, codes), true);
  assert.equal(isLossless("x.js", before, bad, codes), false);
  const aliased = 'import { identify as callsignIdentify } from "@callsign/runtime";\n\nconst identify = 1;\nthrow callsignIdentify(new Error("x"), "APP-1A2B3C");\n';
  assert.equal(isLossless("x.ts", '\nconst identify = 1;\nthrow new Error("x");\n', aliased, codes), true);
});

test("classifyThrow sorts uncovered throws by cause", () => {
  const src = 'try {} catch (e) { throw e }\nconst x = 1; throw x;\nthrow new Weird();\nthrow make();\nthrow "str";\nthrow this.err;\n';
  const kinds = throwsIn("x.js", src).map((t) => classifyThrow(src, t));
  assert.deepEqual(
    kinds.map((k) => k.category),
    ["rethrow", "thrown-variable", "unrecognized-constructor", "unrecognized-call", "non-error-value", "thrown-variable"],
  );
  assert.equal(kinds[2].detail, "Weird");
});

test("normalizeReason groups reasons that differ only by names", () => {
  assert.equal(normalizeReason('"./errors" has no export named "FST_X" that Callsign can follow'), '"…" has no export named "…" that Callsign can follow');
  assert.equal(normalizeReason("class `A` is not known to extend Error: `B` is gone"), "class `…` is not known to extend Error");
});

test("reporters read failures by name", () => {
  const v = vitestJson(
    {
      numTotalTests: 3,
      numPassedTests: 1,
      numPendingTests: 1,
      testResults: [
        { name: "/r/a.test.ts", status: "failed", assertionResults: [{ status: "failed", fullName: "x y" }] },
        { name: "/r/b.test.ts", status: "failed", assertionResults: [] },
      ],
    },
    "/r",
  );
  assert.deepEqual(v.failures, ["a.test.ts > x y", "b.test.ts (file failed)"]);
  const m = mochaJson({ stats: { tests: 2, passes: 1, pending: 0 }, failures: [{ fullTitle: "app x" }] });
  assert.deepEqual([m.failed, m.failures], [1, ["app x"]]);
  const tap = [
    "TAP version 13",
    "# Subtest: suite",
    "    # Subtest: inner",
    "    not ok 1 - inner",
    "    ok 2 - fine",
    "    not ok 3 - skipped one # SKIP",
    "not ok 1 - suite",
    "1..1",
    "# tests 3",
    "# pass 1",
    "# fail 1",
    "# skipped 1",
  ].join("\n");
  const n = nodeTap(tap);
  assert.deepEqual(n.failures, ["suite > inner"]);
  assert.deepEqual([n.total, n.passed, n.failed, n.skipped], [3, 1, 1, 1]);
});

test("parseList trims entries and drops empty ones", () => {
  assert.deepEqual(parseList("express, hono"), ["express", "hono"]);
  assert.deepEqual(parseList(" express ,,hono, "), ["express", "hono"]);
  assert.equal(parseList(undefined), undefined);
});

test("parseJsonReport skips log lines before the report", () => {
  assert.deepEqual(parseJsonReport('warn: x\n{"a":1}', "repo"), { a: 1 });
});

test("parseJsonReport reports a missing or broken report with context, not a bare SyntaxError", () => {
  assert.throws(() => parseJsonReport("no braces here", "hono: test run (before)", "boom"), (e) => {
    assert.ok(!(e instanceof SyntaxError));
    assert.match(e.message, /^hono: test run \(before\): the output has no JSON report/);
    assert.match(e.message, /boom/);
    return true;
  });
  assert.throws(() => parseJsonReport('{"a":', "hono: test run (before)"), /^Error: hono: test run \(before\): the JSON report cannot be read/);
});

for (const runtime of ["@callsign/runtime", "@callsign/runtime/next"]) {
  for (const eol of ["\n", "\r\n"]) {
    test("round trip " + runtime + " " + JSON.stringify(eol), () => {
      const before = "throw new Error();" + eol;
      const call = 'id(new Error(), "APP-1A2B3C")';
      for (const header of ['import { identify as id } from "' + runtime + '";', 'const { identify: id } = require("' + runtime + '");']) {
        const after = [header, "", "throw " + call + ";", ""].join(eol);
        assert.ok(isLossless("x.ts", before, after, codes));
        assert.ok(!isLossless("x.ts", before, after.replace(runtime, runtime + "/other"), codes));
        assert.ok(!isLossless("x.ts", before, after.replace("throw", "xthrow"), codes));
        const shadow = header + eol + "function f(id) { return " + call + "; }";
        assert.equal(unwrap("x.ts", shadow, codes), shadow);
      }
    });
  }
}

test("prefix-only insertion preserves the expression after a leading semicolon", () => {
  const before = 'import "a"\r\n;(globalThis.x = 1);';
  const after = before.replace(";", ';\r\nimport { identify } from "@callsign/runtime/next";');
  assert.ok(isLossless("x.ts", before, after, codes));
  assert.ok(!isLossless("x.ts", before, after.replace("1", "2"), codes));
});
