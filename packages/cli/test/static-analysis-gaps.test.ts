import { afterEach, describe, expect, it } from "vitest";
import { scanSource } from "../src/scan.js";
import { analyzeSource } from "../src/exposure.js";
import { fixture, type Fixture } from "./helpers.js";

/** Static analysis gaps that made provably fresh error calls ambiguous (issue #94). */
let fx: Fixture;
afterEach(() => fx?.cleanup());

async function scan(files: Record<string, string>) {
  fx = fixture(files);
  const { json } = await fx.cli("scan", "--json");
  return {
    sites: json.sites.map((s: any) => `${s.file}:${s.line} ${s.kind}`),
    ambiguous: json.ambiguous.map((a: any) => `${a.file}:${a.line} ${a.reason}`),
  };
}

describe("factory return branches", () => {
  it("two returns calling the same helper are not a recursive factory", async () => {
    const r = await scan({
      "src/errors.ts": [
        "function base(m: string) { return new Error(m); }",
        "export function make(n: number) {",
        "  if (n > 0) return base('a');",
        "  return base('b');",
        "}",
      ].join("\n"),
      "src/app.ts": 'import { make } from "./errors";\nexport function run() {\n  throw make(1);\n}\n',
    });
    expect(r.ambiguous).toEqual([]);
    expect(r.sites).toEqual(["src/app.ts:3 Error"]);
  });

  it("a factory that really calls itself is still recursive", async () => {
    const r = await scan({
      "src/errors.ts":
        "export function make(n: number): Error {\n  if (n > 0) return make(n - 1);\n  return new Error('x');\n}\n",
      "src/app.ts": 'import { make } from "./errors";\nexport function run() {\n  throw make(1);\n}\n',
    });
    expect(r.sites).toEqual([]);
    expect(r.ambiguous.join("\n")).toMatch(/recursive/);
  });
});

describe("Object.* helpers", () => {
  const errors = "export const errors = { notFound: () => new Error('nf') };\n";
  for (const call of [
    "Object.keys(errors)",
    "Object.entries(errors)",
    "Object.values(errors)",
    "Object.freeze(errors)",
  ]) {
    it(`${call} does not make the object ambiguous`, async () => {
      const r = await scan({
        "src/errors.ts": errors,
        "src/app.ts": `import { errors } from "./errors";\n${call};\nexport function run() {\n  throw errors.notFound();\n}\n`,
      });
      expect(r.ambiguous).toEqual([]);
      expect(r.sites).toEqual(["src/app.ts:4 Error"]);
    });
  }

  for (const call of [
    "Object.assign(errors, {})",
    "Object.defineProperty(errors, 'x', {})",
    "Object.setPrototypeOf(errors, null)",
  ]) {
    it(`${call} still marks the object as modified`, async () => {
      const r = await scan({
        "src/errors.ts": errors,
        "src/app.ts": `import { errors } from "./errors";\n${call};\nexport function run() {\n  throw errors.notFound();\n}\n`,
      });
      expect(r.sites).toEqual([]);
      expect(r.ambiguous).toHaveLength(1);
    });
  }
});

describe("export and declaration forms", () => {
  it("follows `export * as errors from ...`", async () => {
    const r = await scan({
      "src/errors.ts": "export function gone() { return new Error('gone'); }\n",
      "src/index.ts": 'export * as errors from "./errors";\n',
      "src/app.ts": 'import { errors } from "./index";\nexport function run() {\n  throw errors.gone();\n}\n',
    });
    expect(r.ambiguous).toEqual([]);
    expect(r.sites).toEqual(["src/app.ts:3 Error"]);
  });

  it("follows `export const { NotFound } = codes`", async () => {
    const r = await scan({
      "src/errors.ts":
        "export class NotFound extends Error {}\nexport const codes = { NotFound };\nexport const { NotFound: Missing } = codes;\n",
      "src/app.ts": 'import { Missing } from "./errors";\nexport function run() {\n  throw new Missing("x");\n}\n',
    });
    expect(r.ambiguous).toEqual([]);
    expect(r.sites).toEqual(["src/app.ts:3 NotFound"]);
  });

  it("follows a named function expression as the default export", async () => {
    const r = await scan({
      "src/errors.ts": "export default (function makeErr() { return new Error('x'); });\n",
      "src/app.ts": 'import makeErr from "./errors";\nexport function run() {\n  throw makeErr();\n}\n',
    });
    expect(r.ambiguous).toEqual([]);
    expect(r.sites).toEqual(["src/app.ts:3 Error"]);
  });

  it("follows inline classes, functions, methods and objects in `module.exports = { ... }`", async () => {
    const r = await scan({
      "src/errors.cjs": [
        "module.exports = {",
        "  Gone: class Gone extends Error {},",
        "  late: () => new RangeError('late'),",
        "  early: function () { return new TypeError('early'); },",
        "  method() { return new Error('m'); },",
        "  nested: { deep: () => new Error('d') },",
        "};",
      ].join("\n"),
      "src/app.cjs": [
        'const errors = require("./errors.cjs");',
        "exports.run = function (n) {",
        "  if (n === 1) throw new errors.Gone('g');",
        "  if (n === 2) throw errors.late();",
        "  if (n === 3) throw errors.early();",
        "  if (n === 4) throw errors.method();",
        "  if (n === 5) throw errors.nested.deep();",
        "};",
      ].join("\n"),
    });
    expect(r.ambiguous).toEqual([]);
    expect(r.sites).toEqual([
      "src/app.cjs:3 Gone",
      "src/app.cjs:4 RangeError",
      "src/app.cjs:5 TypeError",
      "src/app.cjs:6 Error",
      "src/app.cjs:7 Error",
    ]);
  });
});

describe("ambient TypeScript declarations", () => {
  it("`declare const Error` and `declare class Error` do not shadow the built-in", () => {
    for (const decl of [
      "declare const Error: ErrorConstructor;",
      "declare class Error {}",
      "declare global { const Error: ErrorConstructor; }",
    ]) {
      const s = scanSource("a.ts", `${decl}\nthrow new Error("x");`);
      expect(
        s.sites.map((x) => x.kind),
        decl,
      ).toEqual(["Error"]);
    }
  });

  it("a real declaration still shadows the built-in", () => {
    expect(scanSource("a.ts", `const Error = Object;\nthrow new Error("x");`).sites).toEqual([]);
  });

  it("reads through `as` and `satisfies` casts on require(), destructured objects and codes", () => {
    const required = scanSource(
      "a.ts",
      `const { identify } = require("@callsign/runtime") as any;\nthrow identify(new Error("x"), "APP-00000001");`,
    );
    expect(required.sites[0]?.code).toBe("APP-00000001");
    const cast = scanSource(
      "a.ts",
      `import { identify } from "@callsign/runtime";\nthrow identify(new Error("x"), "APP-00000002" as const);`,
    );
    expect(cast.sites[0]?.code).toBe("APP-00000002");
    // The rewrite range covers the literal only, so `as const` stays in place.
    const src = `import { identify } from "@callsign/runtime";\nthrow identify(new Error("x"), "APP-00000002" as const);`;
    expect(src.slice(cast.sites[0]!.codeStart!, cast.sites[0]!.codeEnd!)).toBe('"APP-00000002"');
  });

  it("a destructured require with a cast still binds the import", async () => {
    const r = await scan({
      "src/errors.cjs": "exports.gone = function () { return new Error('gone'); };\n",
      "src/app.ts":
        'const errors = require("./errors.cjs") as any;\nexport function run() {\n  throw errors.gone();\n}\n',
    });
    expect(r.ambiguous).toEqual([]);
    expect(r.sites).toEqual(["src/app.ts:3 Error"]);
  });

  it("exposure resolves a module constant written with `as const`", () => {
    const code = "APP-AAAAAAAA";
    const registry = {
      schemaVersion: 1,
      namespace: "APP",
      errors: { [code]: { status: "active", file: "a.ts", symbol: "f", kind: "annotation", message: "x" } },
    } as never;
    const source = `const MESSAGE_CODE = "${code}" as const;\nexport function f() {\n  try { run(); } catch {\n    // callsign:failure ${code} Save failed\n    return show(MESSAGE_CODE);\n  }\n}\n`;
    const { findings } = analyzeSource("src/a.ts", source, registry, "APP");
    expect(findings).toHaveLength(1);
    expect(findings[0]!.status).toBe("referenced");
  });
});
