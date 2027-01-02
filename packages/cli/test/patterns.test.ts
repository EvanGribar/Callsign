import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { codesIn, fixture, type Fixture } from "./helpers.js";

/**
 * Runs the CLI over test/fixtures/patterns. Lines marked `// site` must be
 * identified, lines marked `// ambiguous` must be reported and left untouched,
 * and nothing else may be reported or changed.
 */
const root = join(dirname(fileURLToPath(import.meta.url)), "fixtures/patterns");
const runtimeDir = join(dirname(fileURLToPath(import.meta.url)), "../../runtime");

function readTree(dir: string, out: Record<string, string> = {}): Record<string, string> {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) readTree(abs, out);
    else out[relative(root, abs).split("\\").join("/")] = readFileSync(abs, "utf8");
  }
  return out;
}

const files = Object.fromEntries(Object.entries(readTree(root)).filter(([f]) => f.startsWith("src/")));

function marked(marker: string): string[] {
  const out: string[] = [];
  for (const [file, text] of Object.entries(files)) {
    text.split("\n").forEach((line, i) => {
      if (line.trimEnd().endsWith(`// ${marker}`)) out.push(`${file}:${i + 1}`);
    });
  }
  return out.sort();
}

const loc = (s: { file: string; line: number }) => `${s.file}:${s.line}`;

let fx: Fixture;
afterEach(() => fx?.cleanup());

describe("supported patterns fixture", () => {
  it("scan finds every marked site and reports every marked ambiguous location", async () => {
    fx = fixture(files);
    const r = await fx.cli("scan", "--json");
    expect(r.code).toBe(0);
    expect(r.json.sites.map(loc).sort()).toEqual(marked("site"));
    expect(r.json.ambiguous.map(loc).sort()).toEqual(marked("ambiguous"));
  });

  it("names the error class for custom classes, aliases, re-exports and factories", async () => {
    fx = fixture(files);
    const { json } = await fx.cli("scan", "--json");
    const kinds = Object.fromEntries(json.sites.map((s: any) => [`${s.file}:${s.line}`, [s.kind, s.message]]));
    expect(kinds["src/classes.ts:8"]).toEqual(["AppError", "Missing id"]);
    expect(kinds["src/classes.ts:9"]).toEqual(["NotFoundError", "No such item"]);
    expect(kinds["src/classes.ts:10"]).toEqual(["ValidationError", "Bad id"]);
    expect(kinds["src/classes.ts:11"]).toEqual(["ConflictError", "Conflict"]);
    expect(kinds["src/classes.ts:12"]).toEqual(["LocalError", "Local"]);
    expect(kinds["src/classes.ts:13"]).toEqual(["AppError", "Through a barrel"]);
    expect(kinds["src/factories.ts:11"]).toEqual(["ValidationError", null]);
    expect(kinds["src/factories.ts:12"]).toEqual(["NotFoundError", null]);
    expect(kinds["src/factories.ts:13"]).toEqual(["Error", null]);
    expect(kinds["src/factories.ts:14"]).toEqual(["Error", "Called without new"]);
    expect(kinds["src/factories.ts:16"]).toEqual(["HttpError", null]);
    expect(kinds["src/factories.ts:17"]).toEqual(["Error", null]);
    expect(kinds["src/promises.ts:4"]).toEqual(["TypeError", "id is required"]);
    expect(kinds["src/promises.ts:6"]).toEqual(["NotFoundError", null]);
  });

  it("explains why each ambiguous location was not transformed", async () => {
    fx = fixture(files);
    const { json } = await fx.cli("scan", "--json");
    const reasons = Object.fromEntries(json.ambiguous.map((a: any) => [`${a.file}:${a.line}`, a.reason]));
    expect(reasons["src/classes.ts:14"]).toMatch(/"some-package", and `HttpError` is not a known error class of that package/);
    expect(reasons["src/classes.ts:15"]).toMatch(/`NotAnError` does not extend Error/);
    expect(reasons["src/factories.ts:15"]).toMatch(/does not return a new error from every `return`/);
    expect(reasons["src/factories.ts:18"]).toMatch(/properties of `patched` are assigned in this file/);
  });

  it("generate wraps only proven sites, check passes, and a second run changes nothing", async () => {
    fx = fixture(files);
    const first = await fx.cli("generate", "--json");
    expect(first.code).toBe(0);
    expect(first.json.assigned.map(loc).sort()).toEqual(marked("site"));
    expect(first.json.skipped).toEqual([]);
    expect(first.json.ambiguous.map(loc).sort()).toEqual(marked("ambiguous"));

    // Ambiguous lines are byte-for-byte unchanged.
    for (const at of marked("ambiguous")) {
      const [file, line] = at.split(":") as [string, string];
      const before = files[file]!.split("\n")[Number(line) - 1];
      expect(fx.read(file).split("\n")).toContain(before);
    }

    const expected = {
      "src/promises.ts": [
        `return Promise.reject(identify(new TypeError("id is required"), "`,
        `reject(identify(new NotFoundError(\`No item \${id}\`), "`,
        `fail(identify(new Error("timeout"), "`,
      ],
      "src/factories.ts": [`throw identify(invalid("amount"), "`, `throw identify(Error("Called without new"), "`],
    };
    for (const [file, snippets] of Object.entries(expected)) {
      for (const s of snippets) expect(fx.read(file)).toContain(s);
    }
    // Declarations and factories themselves are not modified.
    expect(fx.read("src/lib/errors.ts")).toBe(files["src/lib/errors.ts"]);
    expect(fx.read("src/ignored.ts")).toBe(files["src/ignored.ts"]);

    expect((await fx.cli("check", "--json")).json.ok).toBe(true);

    const snapshot = Object.fromEntries(Object.keys(files).map((f) => [f, fx.read(f)]));
    const registry = fx.read(".callsign/errors.json");
    const second = await fx.cli("generate", "--json");
    expect(second.json.assigned).toEqual([]);
    expect(second.json.filesChanged).toEqual([]);
    expect(second.json.registry.changed).toBe(false);
    for (const f of Object.keys(files)) expect(fx.read(f)).toBe(snapshot[f]);
    expect(fx.read(".callsign/errors.json")).toBe(registry);
  });

  it("keeps identifiers stable when code moves and lines shift", async () => {
    fx = fixture(files);
    await fx.cli("generate");
    const before = codesIn(fx.read("src/classes.ts"));
    fx.write("src/classes.ts", `// header\n\n${fx.read("src/classes.ts")}`);
    fx.move("src/promises.ts", "src/async/promises.ts");
    fx.write("src/async/promises.ts", fx.read("src/async/promises.ts").replace(`"./lib/errors"`, `"../lib/errors"`));
    const r = await fx.cli("generate", "--json");
    expect(r.json.assigned).toEqual([]);
    expect(codesIn(fx.read("src/classes.ts"))).toEqual(before);
    expect((await fx.cli("check", "--json")).json.ok).toBe(true);
  });

  it("follows CommonJS exports and destructured require of project files", async () => {
    fx = fixture({
      "src/errors.cjs": `class AppError extends Error {}\nconst gone = () => new AppError("gone");\nmodule.exports = { AppError, gone };\n`,
      "src/more.cjs": `exports.Teapot = class Teapot extends Error {};\n`,
      "src/use.cjs": [
        `const { AppError, gone } = require("./errors.cjs");`,
        `const { Teapot } = require("./more.cjs");`,
        `const lib = require("./errors.cjs");`,
        `function a() { throw new AppError("a"); }`,
        `function b() { throw gone(); }`,
        `function c() { throw new Teapot(); }`,
        `function d() { throw new lib.AppError("d"); }`,
        ``,
      ].join("\n"),
    });
    const r = await fx.cli("generate", "--json");
    expect(r.json.assigned.map((s: any) => [s.line, s.kind])).toEqual([
      [4, "AppError"],
      [5, "AppError"],
      [6, "Teapot"],
      [7, "AppError"],
    ]);
    expect(r.json.ambiguous).toEqual([]);
    expect(fx.read("src/use.cjs")).toMatch(/^const \{ identify \} = require\("@callsign-dev\/runtime"\);/);
    expect((await fx.cli("check", "--json")).json.ok).toBe(true);
  });

  it("only follows a destructured require() when require is the CommonJS global", async () => {
    fx = fixture({
      "src/errors.cjs": `class AppError extends Error {}\nmodule.exports = { AppError };\n`,
      "src/fake.cjs": [
        `function require(_) { return { AppError: class {} }; }`,
        `const { AppError } = require("./errors.cjs");`,
        `function f() { throw new AppError("x"); }`,
        ``,
      ].join("\n"),
    });
    const r = await fx.cli("generate", "--json");
    expect(r.json.assigned).toEqual([]);
    expect(r.json.ambiguous.map((a: any) => [a.file, a.line])).toEqual([["src/fake.cjs", 3]]);
  });

  it("generated code gives every identified site its own code at runtime; unsafe factories are left alone", async () => {
    fx = fixture({
      "package.json": `{ "type": "module" }`,
      "src/factories.mjs": [
        `export function safe(what) { if (!what) throw new TypeError("what is required"); return new Error(what + " failed"); }`,
        `export function makeError(ok) { if (ok) return new Error("x"); }`,
        `export function swapped() { return new Error("fresh"); }`,
        `const shared = new Error("shared");`,
        `swapped = () => shared;`,
        `export function a() { throw safe("a"); }`,
        `export function b() { throw safe("b"); }`,
        `export function c() { throw makeError(false); }`,
        `export function d() { throw swapped(); }`,
        `export function e() { throw swapped(); }`,
        `export function f() { return Promise.reject(safe("f")); }`,
        `export function g() { return new Promise((_, reject) => reject(new RangeError("g"))); }`,
        ``,
      ].join("\n"),
    });
    const r = await fx.cli("generate", "--json");
    expect(r.code).toBe(0);
    expect(r.json.assigned.map((s: any) => s.line)).toEqual([1, 6, 7, 11, 12]);
    expect(r.json.ambiguous.map((s: any) => [s.line, s.expression])).toEqual([
      [8, "makeError(false)"],
      [9, "swapped()"],
      [10, "swapped()"],
    ]);
    expect((await fx.cli("check", "--json")).json.ok).toBe(true);

    // Run the instrumented module against the real runtime.
    mkdirSync(join(fx.root, "node_modules/@callsign-dev"), { recursive: true });
    symlinkSync(runtimeDir, join(fx.root, "node_modules/@callsign-dev/runtime"), "junction");
    fx.write(
      "run.mjs",
      `import { getErrorCode } from "@callsign-dev/runtime";
import * as m from "./src/factories.mjs";
const out = {};
for (const name of ["a", "b", "c", "d", "e"]) {
  try { m[name](); } catch (err) { out[name] = err === undefined ? "undefined" : getErrorCode(err) ?? null; }
}
for (const name of ["f", "g"]) out[name] = await m[name]().catch((err) => getErrorCode(err));
console.log(JSON.stringify(out));
`,
    );
    const result = JSON.parse(execFileSync(process.execPath, [join(fx.root, "run.mjs")], { cwd: fx.root }).toString());
    // Codes as assigned to each source line (before the runtime import was added).
    const codeOn = (line: number) => r.json.assigned.find((s: any) => s.line === line)?.code;
    expect(result).toEqual({
      a: codeOn(6),
      b: codeOn(7),
      c: "undefined", // a fall-through factory: no code was invented for it
      d: null,
      e: null, // the shared object was never tagged, so no site can report the wrong identity
      f: codeOn(11),
      g: codeOn(12),
    });
    expect(new Set([result.a, result.b, result.f, result.g]).size).toBe(4);
  });

  it("CommonJS: mutable require bindings and replacing constructors get no code; safe sites keep their own", async () => {
    fx = fixture({
      "src/errors.cjs": [
        `function makeError() { return new Error("fresh"); }`,
        `const shared = new Error("shared");`,
        `class Replaces extends Error { constructor() { super("replaced"); return shared; } }`,
        `class Plain extends Error {}`,
        `module.exports = { makeError, Replaces, Plain };`,
        ``,
      ].join("\n"),
      "src/use.cjs": [
        `let { makeError } = require("./errors.cjs");`,
        `const { makeError: stable, Replaces, Plain } = require("./errors.cjs");`,
        `const shared = new Error("shared");`,
        `makeError = () => shared;`,
        `function a() { throw makeError(); }`,
        `function b() { throw makeError(); }`,
        `function c() { throw new Replaces(); }`,
        `function d() { throw new Replaces(); }`,
        `function e() { throw stable(); }`,
        `function f() { throw new Plain("p"); }`,
        `module.exports = { a, b, c, d, e, f };`,
        ``,
      ].join("\n"),
    });
    const r = await fx.cli("generate", "--json");
    expect(r.code).toBe(0);
    expect(r.json.assigned.map((s: any) => [s.file, s.line])).toEqual([
      ["src/use.cjs", 9],
      ["src/use.cjs", 10],
    ]);
    expect(r.json.ambiguous.map((s: any) => [s.line, s.reason])).toEqual([
      [5, expect.stringMatching(/`makeError` is reassigned/)],
      [6, expect.stringMatching(/`makeError` is reassigned/)],
      [7, expect.stringMatching(/constructor of `Replaces` returns a value/)],
      [8, expect.stringMatching(/constructor of `Replaces` returns a value/)],
    ]);

    mkdirSync(join(fx.root, "node_modules/@callsign-dev"), { recursive: true });
    symlinkSync(runtimeDir, join(fx.root, "node_modules/@callsign-dev/runtime"), "junction");
    fx.write(
      "run.cjs",
      `const { getErrorCode } = require("@callsign-dev/runtime");
const m = require("./src/use.cjs");
const out = {};
for (const name of ["a", "b", "c", "d", "e", "f"]) {
  try { m[name](); } catch (err) { out[name] = getErrorCode(err) ?? null; }
}
console.log(JSON.stringify(out));
`,
    );
    const result = JSON.parse(execFileSync(process.execPath, [join(fx.root, "run.cjs")], { cwd: fx.root }).toString());
    const codeOn = (line: number) => r.json.assigned.find((s: any) => s.line === line)?.code;
    // Shared objects are never tagged, so no site reports another site's identity.
    expect(result).toEqual({ a: null, b: null, c: null, d: null, e: codeOn(9), f: codeOn(10) });
  });
});
