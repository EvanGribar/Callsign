import { afterEach, describe, expect, it } from "vitest";
import { scanSource } from "../src/scan.js";
import { fixture, type Fixture } from "./helpers.js";

const RT = `import { identify } from "@callsign/runtime";\n`;

describe("scanSource: detection", () => {
  it("finds throw new Error(...) and built-in subclasses", () => {
    const s = scanSource(
      "a.ts",
      `
      function a() { throw new Error("a"); }
      function b() { throw new TypeError(\`b\`); }
      function c(x: number) { throw new RangeError("c" + x); }
    `,
    );
    expect(s.sites.map((x) => [x.kind, x.symbol, x.message, x.code])).toEqual([
      ["Error", "a", "a", null],
      ["TypeError", "b", "b", null],
      ["RangeError", "c", null, null],
    ]);
  });

  it("ignores errors that are not thrown directly and text in strings/comments", () => {
    const s = scanSource(
      "a.ts",
      `
      const e = new Error("not thrown");
      function g() { throw e; }
      // throw new Error("comment")
      const str = 'throw new Error("string")';
    `,
    );
    expect(s.sites).toEqual([]);
    expect(s.ambiguous).toEqual([]);
  });

  it("recognizes identify() only when imported from the runtime", () => {
    const withImport = scanSource("a.ts", `${RT}function f() { throw identify(new Error("x"), "APP-8F29C2A1"); }`);
    expect(withImport.sites).toHaveLength(1);
    expect(withImport.sites[0]).toMatchObject({ code: "APP-8F29C2A1", kind: "Error", symbol: "f", message: "x" });

    const aliased = scanSource(
      "a.ts",
      `import { identify as tag } from "@callsign/runtime";\nthrow tag(new Error("x"), "APP-00000001");`,
    );
    expect(aliased.sites[0]?.code).toBe("APP-00000001");

    const required = scanSource(
      "a.cjs",
      `const { identify } = require("@callsign/runtime");\nthrow identify(new Error("x"), "APP-00000002");`,
    );
    expect(required.sites[0]?.code).toBe("APP-00000002");

    // A user-defined identify() is not ours: it never counts as a code, and only passes the new error through.
    const foreign = scanSource(
      "a.ts",
      `function identify(e: any, c: string) { return e; }\nthrow identify(new Error("x"), "APP-00000003");`,
    );
    expect(foreign.sites.map((s) => s.code)).toEqual([null]);
  });

  it("names enclosing symbols for methods, arrows and object members", () => {
    const s = scanSource(
      "a.tsx",
      `
      class Cart { add() { throw new Error("1"); } }
      const handler = async () => { throw new Error("2"); };
      const api = { get() { throw new Error("3"); }, post: () => { throw new Error("4"); } };
      export default function () { throw new Error("5"); }
      export function View() { return <div onClick={() => { throw new Error("6"); }} />; }
      throw new Error("7");
    `,
    );
    expect(s.sites.map((x) => x.symbol)).toEqual(["Cart.add", "handler", "get", "post", "default", "View", null]);
  });

  it("parses JS, JSX and TS generics", () => {
    expect(
      scanSource("a.js", `export const C = () => <b>{x}</b>; function f(){ throw new Error("a"); }`).sites,
    ).toHaveLength(1);
    expect(scanSource("a.ts", `const id = <T,>(v: T) => v; function f(){ throw new Error("a"); }`).sites).toHaveLength(
      1,
    );
  });

  it("throws on invalid syntax rather than reporting an empty scan", () => {
    expect(() => scanSource("a.ts", `function (`)).toThrow();
  });

  it("is deterministic", () => {
    const src = `function a(){ throw new Error("a"); } function b(){ throw new Error("b"); }`;
    expect(scanSource("a.ts", src).sites).toEqual(scanSource("a.ts", src).sites);
  });
});

const sites = (src: string, file = "a.ts") => scanSource(file, src).sites.map((x) => [x.line, x.kind]);
const ambiguous = (src: string, file = "a.ts") => scanSource(file, src).ambiguous.map((x) => [x.line, x.reason]);

describe("scanSource: custom error classes", () => {
  it("follows extends chains through local classes and class expressions", () => {
    expect(
      sites(`class A extends Error {}
class B extends A {}
const C = class extends RangeError {};
throw new A();
throw new B();
throw new C();`),
    ).toEqual([
      [4, "A"],
      [5, "B"],
      [6, "C"],
    ]);
  });

  it("reports classes it cannot prove are errors", () => {
    const src = `class Plain {}
class Shadow extends Error {}
let Reassignable = class extends Error {};
class Circular1 extends Circular2 {}
class Circular2 extends Circular1 {}
class FromCall extends mixin(Error) {}
throw new Plain();
throw new Reassignable();
throw new Circular1();
throw new FromCall();
throw new Unknown();
function f(Shadow: any) { throw new Shadow(); }`;
    expect(sites(src)).toEqual([]);
    expect(ambiguous(src).map(([line]) => line)).toEqual([7, 8, 9, 10, 11, 12]);
    expect(ambiguous(src)[2]![1]).toMatch(/circular/);
  });

  it("does not treat a class that shadows a built-in name as the built-in", () => {
    expect(sites(`class Error {}\nthrow new Error("x");`)).toEqual([]);
  });

  it("without a project index, imported classes are ambiguous rather than guessed", () => {
    const s = scanSource("a.ts", `import { AppError } from "./errors";\nthrow new AppError("x");`);
    expect(s.sites).toEqual([]);
    expect(s.ambiguous[0]?.reason).toMatch(/not a scanned file/);
  });
});

describe("scanSource: error factories", () => {
  it("recognizes functions whose every return is a new error", () => {
    expect(
      sites(`class AppError extends Error {}
function a() { return new AppError("a"); }
const b = (x: string) => new TypeError(x);
const c = function () { if (Math.random()) return new Error("1"); return new RangeError("2"); };
const d = () => a();
const e = () => new AppError("e") as Error;
throw a();
throw b("x");
throw c();
throw d();
throw e();`),
    ).toEqual([
      [7, "AppError"],
      [8, "TypeError"],
      [9, null],
      [10, "AppError"],
      [11, "AppError"],
    ]);
  });

  it("reports async, generator, recursive, mixed and reassignable factories", () => {
    const src = `async function a() { return new Error(); }
function* b() { return new Error(); }
function c(): Error { return c(); }
function d(x: boolean) { if (x) return new Error(); return "nope"; }
let e = () => new Error();
function f() {}
throw a();
throw b();
throw c();
throw d(true);
throw e();
throw f();`;
    expect(sites(src)).toEqual([]);
    expect(ambiguous(src).map(([line]) => line)).toEqual([7, 8, 9, 10, 11, 12]);
  });

  it("ignores call sites of factories that already identify their errors", () => {
    const s = scanSource(
      "a.ts",
      `import { identify } from "@callsign/runtime";
function gone() { return identify(new Error("gone"), "APP-00000001"); }
throw gone();`,
    );
    expect(s.sites.map((x) => x.code)).toEqual(["APP-00000001"]);
    expect(s.ambiguous).toEqual([]);
  });
});

describe("scanSource: Promise rejections", () => {
  it("finds Promise.reject and executor reject calls with new errors", () => {
    expect(
      sites(`Promise.reject(new Error("a"));
new Promise((_res, rej) => rej(new TypeError("b")));
new Promise(function (_res, reject) { setTimeout(() => reject(Error("c"))); });`),
    ).toEqual([
      [1, "Error"],
      [2, "TypeError"],
      [3, "Error"],
    ]);
  });

  it("ignores pass-through values, shadowed names and non-executor callbacks", () => {
    const src = `Promise.reject(err);
function f(Promise: any) { Promise.reject(new Error("x")); }
function g(reject: any) { reject(new Error("x")); }
new Promise((res, reject) => { const inner = (reject: any) => reject(new Error("x")); });
new MyPromise((res, reject) => reject(new Error("x")));
Promise.resolve(new Error("x"));`;
    expect(sites(src)).toEqual([]);
    expect(ambiguous(src)).toEqual([]);
  });
});

describe("scanSource: factories that are not provably safe (review regressions)", () => {
  it("treats factories that can fall through to an implicit return as ambiguous", () => {
    const src = `function a(ok: boolean) { if (ok) return new Error("x"); }
function b(n: number) { switch (n) { case 1: return new Error("1"); default: break; } }
function c() { for (;;) { return new Error("loop"); } }
function d() { try { return new Error("t"); } catch { console.log("swallowed"); } }
function e() { lbl: { return new Error("l"); } }
throw a(false);
throw b(1);
throw c();
throw d();
throw e();`;
    expect(sites(src)).toEqual([]);
    expect(ambiguous(src).map(([line]) => line)).toEqual([6, 7, 8, 9, 10]);
    expect(ambiguous(src)[0]![1]).toMatch(/can finish without a `return`, so it may return undefined/);
  });

  it("still accepts factories where every path returns or throws", () => {
    expect(
      sites(`function a(ok: boolean) { if (ok) return new Error("a"); else return new TypeError("b"); }
function b(ok: boolean) { if (!ok) throw new Error("bad input"); return new RangeError("b"); }
function c() { try { return new Error("t"); } finally { console.log("done"); } }
function d() { try { return new Error("t"); } catch { return new Error("c"); } }
function e() { { return new Error("nested"); } }
throw a(true);
throw b(true);
throw c();
throw d();
throw e();`).filter(([line]) => (line as number) >= 6),
    ).toEqual([
      [6, null],
      [7, "RangeError"],
      [8, "Error"],
      [9, "Error"],
      [10, "Error"],
    ]);
  });

  it("treats reassigned or redeclared factories and classes as ambiguous", () => {
    const src = `function makeError() { return new Error("x"); }
const shared = new Error("shared");
makeError = () => shared;
function a() { throw makeError(); }
function b() { throw makeError(); }
function dup() { return new Error("1"); }
function dup() { return new Error("2"); }
throw dup();
class Swappable extends Error {}
[Swappable] = [class {}];
throw new Swappable();
var both = 1;
function both() { return new Error(); }
throw both();`;
    expect(sites(src)).toEqual([]);
    expect(ambiguous(src).map(([line]) => line)).toEqual([4, 5, 8, 11, 14]);
    expect(ambiguous(src)[0]![1]).toMatch(/`makeError` is reassigned or declared more than once/);
  });

  it("treats classes whose constructor (anywhere in the chain) returns a value as ambiguous", () => {
    const src = `const shared = new Error("shared");
class Replaces extends Error { constructor() { super(); return shared; } }
class Child extends Replaces {}
class Fine extends Error { constructor(m: string) { super(m); if (!m) return; const f = () => { return 1; }; } }
throw new Replaces();
throw new Child();
throw new Fine("ok");`;
    expect(sites(src)).toEqual([[7, "Fine"]]);
    expect(ambiguous(src).map(([line]) => line)).toEqual([5, 6]);
    expect(ambiguous(src)[0]![1]).toMatch(/constructor of `Replaces` returns a value/);
  });
});

describe("AST traversal: inherited enumerable properties", () => {
  it("ignores inherited properties when Object.prototype is polluted", () => {
    const key = "__callsignTestPolluted";
    // An enumerable inherited node on every object: traversing it as a child would recurse forever.
    Object.defineProperty(Object.prototype, key, {
      value: { type: "Identifier", name: "identify", start: 0, end: 0 },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    try {
      const s = scanSource(
        "a.ts",
        `function make(ok: boolean) {
  for (;;) { if (ok) break; return new Error("a"); }
  return new Error("b");
}
function f() { throw make(true); }
function g() { throw new TypeError("g"); }`,
      );
      expect(s.sites.map((x) => [x.symbol, x.kind, x.message])).toEqual([
        ["f", "Error", null],
        ["g", "TypeError", "g"],
      ]);
      expect(s.isNameFree("identify")).toBe(true);
    } finally {
      Reflect.deleteProperty(Object.prototype, key);
    }
  });
});

describe("default scan: declaration exclusions", () => {
  let fx: Fixture | undefined;
  afterEach(() => {
    fx?.cleanup();
    fx = undefined;
  });

  it("excludes .d.ts, .d.mts, and .d.cts by default while scanning .ts, .mts, and .cts", async () => {
    fx = fixture(
      {
        "src/types.d.ts": `export const VERSION: string;\nexport function helper(): void;\n`,
        "src/types.d.mts": `export const ESM_VERSION: string;\nexport function esmHelper(): void;\n`,
        "src/types.d.cts": `export const CJS_VERSION: string;\nexport function cjsHelper(): void;\n`,
        "src/index.ts": `export function fromTs() {\n  throw new Error("ts");\n}\n`,
        "src/index.mts": `export function fromMts() {\n  throw new Error("mts");\n}\n`,
        "src/utils.cts": `export function fromCts() {\n  throw new Error("cts");\n}\n`,
      },
      null,
    );

    const res = await fx.cli("scan", "--json");
    expect(res.code).toBe(0);
    expect(res.json.problems).toEqual([]);
    expect(res.json.filesAnalyzed).toBe(3);
    expect(res.json.sites.map((s: any) => [s.file, s.symbol, s.message])).toEqual([
      ["src/index.mts", "fromMts", "mts"],
      ["src/index.ts", "fromTs", "ts"],
      ["src/utils.cts", "fromCts", "cts"],
    ]);
  });
});
