import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scanSource } from "../src/scan.js";
import { fixture, type Fixture } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

let fx: Fixture;
afterEach(() => fx?.cleanup());

describe("CommonJS single-export and .cts compatibility", () => {
  it("resolves single-export module.exports = MyError in .cjs files with 0 ambiguous diagnostics", async () => {
    fx = fixture({
      "src/error.cjs": `class MyError extends Error {}\nmodule.exports = MyError;\n`,
      "src/use.cjs": `const MyError = require("./error.cjs");\nfunction run() {\n  throw new MyError("boom");\n}\nmodule.exports = { run };\n`,
    });
    const scan = await fx.cli("scan", "--json");
    expect(scan.code).toBe(0);
    expect(scan.json.ambiguous).toEqual([]);
    expect(scan.json.sites).toMatchObject([
      { file: "src/use.cjs", line: 3, kind: "MyError", message: "boom" },
    ]);

    const gen = await fx.cli("generate", "--json");
    expect(gen.code).toBe(0);
    expect(gen.json.assigned).toHaveLength(1);
    expect(fx.read("src/use.cjs")).toContain('const { identify } = require("@callsign-dev/runtime");');
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("resolves inline class/factory module.exports and class with static helper", async () => {
    fx = fixture({
      "src/inline-class.cjs": `module.exports = class InlineError extends Error {};\n`,
      "src/anon-class.cjs": `module.exports = class extends Error {};\n`,
      "src/factory.cjs": `module.exports = (msg) => new Error(msg);\n`,
      "src/with-static.cjs": `class StaticError extends Error {\n  static make(msg) { return new StaticError(msg); }\n}\nmodule.exports = StaticError;\n`,
      "src/use.cjs": [
        `const InlineError = require("./inline-class.cjs");`,
        `const AnonError = require("./anon-class.cjs");`,
        `const makeErr = require("./factory.cjs");`,
        `const StaticError = require("./with-static.cjs");`,
        `function run(n) {`,
        `  if (n === 1) throw new InlineError("a");`,
        `  if (n === 2) throw new AnonError("b");`,
        `  if (n === 3) throw makeErr("c");`,
        `  if (n === 4) throw new StaticError("d");`,
        `  if (n === 5) throw StaticError.make("e");`,
        `}`,
        `module.exports = { run };`,
      ].join("\n"),
    });
    const scan = await fx.cli("scan", "--json");
    expect(scan.code).toBe(0);
    expect(scan.json.ambiguous).toEqual([]);
    expect(scan.json.sites).toMatchObject([
      { line: 6, kind: "InlineError", message: "a" },
      { line: 7, kind: "default", message: "b" },
      { line: 8, kind: "Error", message: null },
      { line: 9, kind: "StaticError", message: "d" },
      { line: 10, kind: "StaticError", message: null },
    ]);
  });

  it("reports ambiguity when module.exports is assigned more than once", async () => {
    fx = fixture({
      "src/error.cjs": `class A extends Error {}\nclass B extends Error {}\nmodule.exports = A;\nmodule.exports = B;\n`,
      "src/use.cjs": `const Err = require("./error.cjs");\nfunction run() { throw new Err("boom"); }\nmodule.exports = { run };\n`,
    });
    const scan = await fx.cli("scan", "--json");
    expect(scan.json.sites).toEqual([]);
    expect(scan.json.ambiguous).toHaveLength(1);
    expect(scan.json.ambiguous[0].reason).toMatch(/assigned more than once/);
  });

  it("preserves shadowed require guard for single-value require()", async () => {
    fx = fixture({
      "src/error.cjs": `class MyError extends Error {}\nmodule.exports = MyError;\n`,
      "src/use.cjs": `function run(require) {\n  const MyError = require("./error.cjs");\n  throw new MyError("boom");\n}\nmodule.exports = { run };\n`,
    });
    const scan = await fx.cli("scan", "--json");
    expect(scan.json.sites).toEqual([]);
    expect(scan.json.ambiguous).toHaveLength(1);
  });

  it("recognizes import rt = require('@callsign-dev/runtime') and rt.identify(...) in .cts files", () => {
    const s = scanSource(
      "src/rt.cts",
      `import rt = require("@callsign-dev/runtime");\nexport function fail() {\n  throw rt.identify(new Error("boom"), "APP-12345678");\n}\n`,
    );
    expect(s.ambiguous).toEqual([]);
    expect(s.sites).toMatchObject([{ kind: "Error", message: "boom", code: "APP-12345678" }]);
    expect(s.throws).toMatchObject([{ outcome: "registered", codes: ["APP-12345678"] }]);

    const next = scanSource(
      "src/rt-next.cts",
      `import rt = require("@callsign-dev/runtime/next");\nexport function fail() {\n  throw rt.identify(new Error("boom"), "APP-12345678");\n}\n`,
    );
    expect(next.ambiguous).toEqual([]);
    expect(next.sites).toMatchObject([{ kind: "Error", message: "boom", code: "APP-12345678" }]);

    // Type-only import = require must not be treated as a runtime binding.
    const typeOnly = scanSource(
      "src/type-only.cts",
      `import type rt = require("@callsign-dev/runtime");\nexport function fail() {\n  throw (rt as any).identify(new Error("boom"), "APP-12345678");\n}\n`,
    );
    expect(typeOnly.sites.map((x) => x.code)).not.toContain("APP-12345678");
  });

  it("resolves export = MyError imported via import MyError = require(...) in .cts files", async () => {
    fx = fixture({
      "src/error.cts": `class MyError extends Error {}\nexport = MyError;\n`,
      "src/inline.cts": `export = class InlineTsError extends Error {};\n`,
      "src/factory.cts": `export = (msg: string) => new Error(msg);\n`,
      "src/use.cts": [
        `import MyError = require("./error");`,
        `import InlineTsError = require("./inline");`,
        `import makeErr = require("./factory");`,
        `export function run(n: number) {`,
        `  if (n === 1) throw new MyError("a");`,
        `  if (n === 2) throw new InlineTsError("b");`,
        `  if (n === 3) throw makeErr("c");`,
        `}`,
      ].join("\n"),
    });
    const scan = await fx.cli("scan", "--json");
    expect(scan.code).toBe(0);
    expect(scan.json.ambiguous).toEqual([]);
    expect(scan.json.sites).toMatchObject([
      { file: "src/use.cts", line: 5, kind: "MyError", message: "a" },
      { file: "src/use.cts", line: 6, kind: "InlineTsError", message: "b" },
      { file: "src/use.cts", line: 7, kind: "Error", message: null },
    ]);
  });

  it("still reports ambiguity when a namespace import targets a file with no default export", async () => {
    fx = fixture({
      "src/errors.ts": `export class NamedError extends Error {}\n`,
      "src/use.ts": `import * as ns from "./errors";\nexport function run() {\n  throw new (ns as any)("boom");\n}\n`,
    });
    const scan = await fx.cli("scan", "--json");
    expect(scan.json.sites).toEqual([]);
    expect(scan.json.ambiguous).toHaveLength(1);
    expect(scan.json.ambiguous[0].reason).toMatch(/namespace import/);
  });

  it("generate on an uninstrumented .cts file emits ESM import, passes check, and compiles with tsc without @types/node", async () => {
    fx = fixture({
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          verbatimModuleSyntax: false,
          types: [],
        },
        include: ["src/**/*.cts"],
      }),
      "src/worker.cts": `export function run(id: string): string {\n  if (!id) throw new Error("missing id");\n  return id;\n}\n`,
    });
    const gen = await fx.cli("generate", "--json");
    expect(gen.code).toBe(0);
    expect(gen.json.skipped).toEqual([]);
    expect(gen.json.assigned).toHaveLength(1);

    const out = fx.read("src/worker.cts");
    expect(out).toContain('import { identify } from "@callsign-dev/runtime";');
    expect(out).not.toContain('require("@callsign-dev/runtime")');
    expect((await fx.cli("check")).code).toBe(0);

    // Link only @callsign-dev/runtime (no @types/node) and run tsc --noEmit.
    mkdirSync(join(fx.root, "node_modules", "@callsign-dev"), { recursive: true });
    symlinkSync(join(ROOT, "packages/runtime"), join(fx.root, "node_modules", "@callsign-dev", "runtime"), "junction");
    const tscBin = join(dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin", "tsc");
    execFileSync(process.execPath, [tscBin, "-p", join(fx.root, "tsconfig.json")], { encoding: "utf8" });
  });
});
