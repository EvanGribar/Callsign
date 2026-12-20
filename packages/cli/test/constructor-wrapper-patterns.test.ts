import { afterEach, describe, expect, it } from "vitest";
import { scanSource } from "../src/scan.js";
import { fixture, type Fixture } from "./helpers.js";

const summary = (src: string) => {
  const s = scanSource("a.ts", src);
  return {
    sites: s.sites.map((x) => [x.line, x.kind, x.message]),
    ambiguous: s.ambiguous.map((x) => [x.line, x.reason]),
    outcomes: s.throws.map((t) => t.outcome),
  };
};

let fx: Fixture;
afterEach(() => fx?.cleanup());

describe("conditional and nullish-coalesced constructors", () => {
  it("identifies `new (c ? A : B)(...)` when every branch is a known error class", () => {
    const r = summary(
      `class A extends Error {}\nclass B extends Error {}\nfunction f(c: boolean) {\n  throw new (c ? A : B)("x");\n}`,
    );
    expect(r.ambiguous).toEqual([]);
    expect(r.sites).toEqual([[4, null, "x"]]);
    expect(
      summary(`class A extends Error {}\nfunction f(c: boolean) { throw new (c ? A : AggregateError)([], "m"); }`)
        .sites,
    ).toEqual([[2, null, null]]);
    expect(r.outcomes).toEqual(["unregistered"]);
  });

  it("keeps the class name when every branch is the same class, and reads built-ins", () => {
    expect(summary(`function f(c: boolean) { throw new (c ? TypeError : TypeError)("y"); }`).sites).toEqual([
      [1, "TypeError", "y"],
    ]);
    expect(summary(`function f(c: boolean) { throw new (c ? Error : TypeError)("y"); }`).sites).toEqual([
      [1, null, "y"],
    ]);
  });

  it("follows `??` and `||` between known classes, nested and through TS casts", () => {
    const base = `class A extends Error {}\nclass B extends Error {}\nclass C extends Error {}\n`;
    expect(summary(`${base}function f(k: any) { throw new (k ?? A)("x"); }`).ambiguous).toHaveLength(1);
    expect(summary(`${base}const k = B;\nfunction f() { throw new (A ?? B)("x"); }`).sites).toHaveLength(1);
    expect(summary(`${base}function f(c: boolean) { throw new ((c ? A : B) || C)("x"); }`).sites).toHaveLength(1);
    expect(summary(`${base}function f() { throw new ((A ?? B) as typeof A)("x"); }`).sites).toHaveLength(1);
  });

  it("stays ambiguous when any branch is not a known error class", () => {
    const base = `class A extends Error {}\nclass Plain {}\n`;
    const params = summary(`${base}function f(p: any) { throw new (p ?? A)("x"); }`);
    expect(params.sites).toEqual([]);
    expect(params.ambiguous[0]![1]).toMatch(/^a constructor in the conditional is ambiguous: /);
    expect(summary(`${base}function f(c: boolean) { throw new (c ? A : Plain)("x"); }`).ambiguous).toHaveLength(1);
    expect(summary(`${base}function f(c: boolean) { throw new (c ? A : Unknown)("x"); }`).ambiguous).toHaveLength(1);
  });

  it("stays ambiguous for an optional-chain property, as in `new (params?.Err ?? Err)(...)`", () => {
    const r = summary(
      `class Err extends Error {}\nfunction f(params?: { Err?: typeof Error }) { throw new (params?.Err ?? Err)("x"); }`,
    );
    expect(r.sites).toEqual([]);
    expect(r.ambiguous).toHaveLength(1);
    expect(r.outcomes).toEqual(["ambiguous"]);
  });

  it("does not treat `a && B` as a constructor choice", () => {
    const r = summary(`class A extends Error {}\nfunction f(c: any) { throw new (c && A)("x"); }`);
    expect(r.sites).toEqual([]);
    expect(r.ambiguous).toHaveLength(1);
  });

  it("wraps the whole expression when rewriting", () => {
    const s = scanSource(
      "a.ts",
      `class A extends Error {}\nclass B extends Error {}\nfunction f(c: boolean) { throw new (c ? A : B)("x"); }`,
    );
    const site = s.sites[0]!;
    expect(s.source.slice(site.start, site.end)).toBe(`new (c ? A : B)("x")`);
  });
});

describe("wrapper helpers that return their argument", () => {
  const wrappers = `function markAssetError(err: Error): Error {\n  (err as any).code = "ASSET";\n  return err;\n}\n`;

  it("identifies the fresh error passed to a wrapper", () => {
    const r = summary(`${wrappers}function f() {\n  throw markAssetError(new Error("load"));\n}`);
    expect(r.ambiguous).toEqual([]);
    expect(r.sites).toEqual([[6, "Error", "load"]]);
    expect(r.outcomes).toEqual(["unregistered"]);
  });

  it("rewrites the inner `new`, leaving the wrapper call in place", () => {
    const s = scanSource("a.ts", `${wrappers}function f() { throw markAssetError(new TypeError("t")); }`);
    const site = s.sites[0]!;
    expect(s.source.slice(site.start, site.end)).toBe(`new TypeError("t")`);
  });

  it("handles arrow wrappers, Object.assign, and a wrapper that is not the first argument", () => {
    const src = `const tag = (e: Error) => Object.assign(e, { tagged: true });\nconst second = (label: string, e: Error) => { (e as any).label = label; return e; };\nconst plain = (e: Error) => e;\nfunction f() { throw tag(new Error("a")); }\nfunction g() { throw second("l", new RangeError("b")); }\nfunction h() { throw plain(new Error("c")); }`;
    const r = summary(src);
    expect(r.ambiguous).toEqual([]);
    expect(r.sites).toEqual([
      [4, "Error", "a"],
      [5, "RangeError", "b"],
      [6, "Error", "c"],
    ]);
  });

  it("follows nested wrappers and conditional arguments", () => {
    const src = `${wrappers}function f(c: boolean) { throw markAssetError(c ? new Error("a") : new TypeError("b")); }\nfunction g() { throw markAssetError(markAssetError(new Error("n"))); }`;
    expect(summary(src).sites.map((s) => s[2])).toEqual(["a", "b", "n"]);
  });

  it("treats a wrapped existing error as a rethrow, not a site", () => {
    const r = summary(`${wrappers}function f(e: Error) { throw markAssetError(e); }`);
    expect(r.sites).toEqual([]);
    expect(r.ambiguous).toEqual([]);
    expect(r.outcomes).toEqual(["skipped"]);
  });

  it("an already-identified argument is not identified twice", () => {
    const src = `import { identify } from "@callsign/runtime";\n${wrappers}function f() { throw markAssetError(identify(new Error("a"), "APP-8F29C2A1")); }`;
    const r = scanSource("a.ts", src);
    expect(r.sites.map((s) => s.code)).toEqual(["APP-8F29C2A1"]);
    expect(r.throws.map((t) => t.outcome)).toEqual(["registered"]);
  });

  it("stays ambiguous when the helper does not always return its argument", () => {
    const cases = [
      `function w(e: Error, c: boolean) { return c ? e : new Error("other"); }`,
      `function w(e: Error) { if (e.message) return e; }`,
      `function w(e: Error) { e = new Error("swapped"); return e; }`,
      `function w(a: Error, b: Error, c: boolean) { return c ? a : b; }`,
      `function w(e: Error) { return e ?? new Error("d"); }`,
    ];
    for (const fn of cases) {
      const r = summary(`${fn}\nfunction f() { throw w(new Error("x")); }`);
      expect(r.sites, fn).toEqual([]);
      expect(r.ambiguous, fn).toHaveLength(1);
    }
  });

  it("stays ambiguous for a helper declared twice or reassigned", () => {
    const r = summary(`let w = (e: Error) => e;\nw = () => new Error("z");\nfunction f() { throw w(new Error("x")); }`);
    expect(r.sites).toEqual([]);
    expect(r.ambiguous).toHaveLength(1);
  });

  it("works through an import from another scanned file", async () => {
    fx = fixture({
      "src/lib.ts": `export function mark(e: Error) { (e as any).m = 1; return e; }\n`,
      "src/a.ts": `import { mark } from "./lib";\nexport function f() { throw mark(new Error("x")); }\n`,
    });
    const { json } = await fx.cli("scan", "--json");
    expect(json.ambiguous).toEqual([]);
    expect(json.sites.map((s: any) => [s.file, s.message])).toEqual([["src/a.ts", "x"]]);
  });
});

describe("generate over the new patterns", () => {
  it("wraps the whole conditional constructor and the argument of a wrapper, leaving the rest alone", async () => {
    fx = fixture({
      "src/a.ts": [
        "class A extends Error {}",
        "class B extends Error {}",
        "function mark(e: Error) { (e as any).m = 1; return e; }",
        'export function f(c: boolean) { throw new (c ? A : B)("one"); }',
        'export function g() { throw mark(new Error("two")); }',
        'export function h(p: any) { throw new (p ?? A)("three"); }',
        "",
      ].join("\n"),
    });
    const r = await fx.cli("generate");
    expect(r.code).toBe(0);
    const text = fx.read("src/a.ts");
    expect(text).toMatch(/throw identify\(new \(c \? A : B\)\("one"\), "[A-Z]+-[0-9A-F]+"\);/);
    expect(text).toMatch(/throw mark\(identify\(new Error\("two"\), "[A-Z]+-[0-9A-F]+"\)\);/);
    expect(text).toContain('throw new (p ?? A)("three");');
    const again = await fx.cli("scan", "--json");
    expect(again.json.ambiguous.map((a: any) => a.expression)).toEqual(['new (p ?? A)("three")']);
  });
});
