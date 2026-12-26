/**
 * One small file per rewritten language, checked out with CRLF line endings (Windows,
 * `core.autocrlf`) and with LF. Codes, the registry and `eject` must not depend on which.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fixture, type Fixture } from "./helpers.js";

let fx: Fixture;
afterEach(() => fx?.cleanup());

const FILES: Record<string, string> = {
  "src/a.ts": '// top\nexport function f() {\n  throw new Error("bad");\n}\n',
  "src/a.py": 'import os\n\ndef f():\n    raise ValueError(\n        "bad"\n    )\n\ndef g():\n    raise KeyError("a" \\\n        "x")\n',
  "src/a.go": 'package a\n\nimport "errors"\n\nfunc f() error {\n\treturn errors.New("bad")\n}\n',
  "src/A.java": 'package a;\n\n/** Doc. */\nclass A {\n  void f() {\n    throw new IllegalStateException("bad");\n  }\n}\n',
  "src/a.kt": 'package a\n\n/** Doc. */\nfun f() {\n    throw IllegalStateException("bad ${g("x")}")\n}\n',
  "src/A.cs": 'using System;\n\nclass A {\n    void F() {\n        throw new InvalidOperationException($"bad {1}");\n    }\n}\n',
  "src/a.php": "<?php\nnamespace A;\n\nfunction f() {\n    throw new \\RuntimeException('bad');\n}\n",
  "src/a.rb": 'def f(h)\n  raise ArgumentError.new("bad #{h["k"]}")\nend\n',
};
const crlf = (text: string) => text.replaceAll("\n", "\r\n");
const REGISTRY = ".callsign/errors.json";

describe("line endings", () => {
  it("CRLF files get codes, keep their line endings, and share a registry with an LF checkout", async () => {
    fx = fixture(Object.fromEntries(Object.entries(FILES).map(([f, s]) => [f, crlf(s)])), { namespace: "APP", include: ["src/**/*"] });
    expect((await fx.cli("generate")).code).toBe(0);
    const coded = Object.fromEntries(Object.keys(FILES).map((f) => [f, readFileSync(join(fx.root, f), "utf8")]));
    for (const [f, text] of Object.entries(coded)) {
      expect(text, f).toMatch(/APP-[0-9A-F]{8}/);
      expect(text.replaceAll("\r\n", ""), f).not.toMatch(/[\r\n]/);
    }
    expect((await fx.cli("check")).code).toBe(0);
    const registry = fx.read(REGISTRY);

    // The same commit on a machine that checks out LF.
    for (const [f, text] of Object.entries(coded)) writeFileSync(join(fx.root, f), text.replaceAll("\r\n", "\n"));
    expect((await fx.cli("generate")).code).toBe(0);
    expect(fx.read(REGISTRY)).toBe(registry);

    // A registry that git converted to CRLF is still valid.
    writeFileSync(join(fx.root, REGISTRY), crlf(registry));
    expect((await fx.cli("check")).code).toBe(0);

    for (const [f, text] of Object.entries(coded)) writeFileSync(join(fx.root, f), text);
    expect((await fx.cli("eject")).code).toBe(0);
    for (const [f, source] of Object.entries(FILES)) expect(fx.read(f), f).toBe(crlf(source));
  });
});
