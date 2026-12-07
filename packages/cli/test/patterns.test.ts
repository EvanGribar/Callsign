import { readdirSync, readFileSync, statSync } from "node:fs";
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
    expect(kinds["src/promises.ts:4"]).toEqual(["TypeError", "id is required"]);
    expect(kinds["src/promises.ts:6"]).toEqual(["NotFoundError", null]);
  });

  it("explains why each ambiguous location was not transformed", async () => {
    fx = fixture(files);
    const { json } = await fx.cli("scan", "--json");
    const reasons = Object.fromEntries(json.ambiguous.map((a: any) => [`${a.file}:${a.line}`, a.reason]));
    expect(reasons["src/classes.ts:14"]).toMatch(/"some-package", which Callsign does not analyze/);
    expect(reasons["src/classes.ts:15"]).toMatch(/`NotAnError` does not extend Error/);
    expect(reasons["src/factories.ts:15"]).toMatch(/does not return a new error from every `return`/);
    expect(reasons["src/factories.ts:16"]).toMatch(/"http-errors"/);
    expect(reasons["src/factories.ts:17"]).toMatch(/member expressions are not resolved/);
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
    ]);
    expect(r.json.ambiguous.map((s: any) => s.line)).toEqual([7]);
    expect(fx.read("src/use.cjs")).toMatch(/^const \{ identify \} = require\("@callsign\/runtime"\);/);
    expect((await fx.cli("check", "--json")).json.ok).toBe(true);
  });
});
