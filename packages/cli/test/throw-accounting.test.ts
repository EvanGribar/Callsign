import { describe, expect, it } from "vitest";
import { scanSource } from "../src/scan.js";
import { fixture } from "./helpers.js";

const RT = `import { identify } from "@callsign/runtime";\n`;
const outcomes = (src: string) => scanSource("a.ts", src).throws.map((t) => [t.outcome, t.skipKind]);

describe("throw accounting: every throw statement has an outcome", () => {
  it("counts a plain new Error as unregistered and an identify() wrapper as registered", () => {
    const s = scanSource(
      "a.ts",
      `${RT}function a() { throw new Error("a"); }\nfunction b() { throw identify(new Error("b"), "APP-8F29C2A1"); }`,
    );
    expect(s.throws.map((t) => t.outcome)).toEqual(["unregistered", "registered"]);
    expect(s.throws[1]!.codes).toEqual(["APP-8F29C2A1"]);
  });

  it("does not silently drop primitive throws", () => {
    const s = scanSource(
      "a.ts",
      `function a() { throw "boom"; }\nfunction b() { throw 42; }\nfunction c(x: string) { throw \`bad \${x}\`; }\nfunction d() { throw undefined; }`,
    );
    expect(s.throws.map((t) => [t.outcome, t.skipKind])).toEqual([
      ["skipped", "primitive"],
      ["skipped", "primitive"],
      ["skipped", "primitive"],
      ["skipped", "primitive"],
    ]);
    expect(s.throws[0]!.reason).toMatch(/primitive/);
    expect(s.sites).toEqual([]);
  });

  it("reports a constructor held in a variable as ambiguous, not skipped", () => {
    const s = scanSource(
      "a.ts",
      `class E extends Error {}\nconst Ctor = E;\nfunction a() { throw new Ctor("x"); }\nfunction b(C: typeof Error) { throw new C("y"); }`,
    );
    expect(s.throws.map((t) => t.outcome)).toEqual(["ambiguous", "ambiguous"]);
    expect(s.throws.every((t) => t.reason)).toBe(true);
    expect(s.ambiguous).toHaveLength(2);
  });

  it("reports a conditional constructor as ambiguous unless every branch is a known error class", () => {
    const s = scanSource("a.ts", `function a(c: boolean, K: any) { throw new (c ? Error : K)("y"); }`);
    expect(s.throws.map((t) => [t.outcome, t.expression])).toEqual([["ambiguous", 'new (c ? Error : K)("y")']]);
    expect(outcomes(`function a(c: boolean) { throw new (c ? Error : TypeError)("y"); }`)).toEqual([
      ["unregistered", null],
    ]);
  });

  it("follows conditional branches and held consts to the errors they create", () => {
    expect(outcomes(`function a(c: boolean) { throw c ? new Error("a") : new TypeError("b"); }`)).toEqual([
      ["unregistered", null],
    ]);
    expect(outcomes(`function b() { const e = new Error("held"); (e as any).status = 404; throw e; }`)).toEqual([
      ["unregistered", null],
    ]);
  });

  it("an ambiguous branch makes the whole throw ambiguous", () => {
    expect(outcomes(`function a(c: boolean, K: any) { throw c ? new Error("a") : new K("b"); }`)).toEqual([
      ["ambiguous", null],
    ]);
  });

  it("skips rethrows, other values and callsign-ignore with a reason each", () => {
    const s = scanSource(
      "a.ts",
      `function a() { try { x(); } catch (err) { throw err; } }
function b(o: { e: Error }) { throw o.e; }
// callsign-ignore
function c() { throw new Error("ignored"); }
function d() {
  // callsign-ignore
  throw new Error("ignored too");
}`,
    );
    expect(s.throws.map((t) => [t.outcome, t.skipKind])).toEqual([
      ["skipped", "rethrow"],
      ["skipped", "other"],
      ["skipped", "ignored"],
      ["skipped", "ignored"],
    ]);
  });

  it("every throw statement is accounted for exactly once", () => {
    const src = `function a(){ throw new Error("a"); }
function b(){ throw "s"; }
function c(K: any){ throw new K(); }
function d(e: unknown){ throw e; }
function e2(){ throw new Error("b"); }`;
    const s = scanSource("a.ts", src);
    expect(s.throws).toHaveLength((src.match(/\bthrow\b/g) ?? []).length);
  });
});

describe("throw accounting: CLI output", () => {
  const SRC = `export class AppError extends Error {}
export function a(id: string) { throw new AppError(\`Order \${id} not found\`); }
export function b() { throw "string"; }
export function c(K: any) { throw new K("x"); }
export function d(cond: boolean, K: any) { throw new (cond ? Error : K)("y"); }
export function e(err: Error) { throw err; }
`;

  it("scan --json lists every throw and a summary", async () => {
    const f = fixture({ "src/a.ts": SRC });
    try {
      const { json } = await f.cli("scan", "--json");
      expect(json.throwSummary).toEqual({
        total: 5,
        registered: 0,
        unregistered: 1,
        ambiguous: 2,
        skipped: 2,
        skippedBy: { rethrow: 1, primitive: 1, ignored: 0, other: 0 },
      });
      expect(json.throws.map((t: any) => t.outcome)).toEqual([
        "unregistered",
        "skipped",
        "ambiguous",
        "ambiguous",
        "skipped",
      ]);
    } finally {
      f.cleanup();
    }
  });

  it("check --json and human output show what was skipped", async () => {
    const f = fixture({ "src/a.ts": SRC });
    try {
      await f.cli("generate");
      const r = await f.cli("check", "--json");
      expect(r.json.ok).toBe(true);
      expect(r.json.summary.throws).toMatchObject({ total: 5, registered: 1, ambiguous: 2, skipped: 2 });
      const human = await f.cli("check");
      expect(human.out).toMatch(/5 throw statements scanned: 1 registered, 0 without a code, 2 ambiguous, 2 skipped/);
      expect(human.out).toMatch(/1 primitive values/);
    } finally {
      f.cleanup();
    }
  });

  it("generate reports what it did with every throw, in text and JSON", async () => {
    const f = fixture({ "src/a.ts": SRC });
    try {
      const dry = await f.cli("generate", "--dry-run", "--json");
      expect(dry.json.throwSummary).toMatchObject({ total: 5, unregistered: 1, ambiguous: 2, skipped: 2 });
      const human = await f.cli("generate", "--dry-run");
      expect(human.out).toMatch(
        /5 throw statements scanned: 0 already had a code, 1 would get one, 2 ambiguous, 2 skipped/,
      );
    } finally {
      f.cleanup();
    }
  });

  it("scan lists primitive throws on purpose but not plain rethrows", async () => {
    const f = fixture({ "src/a.ts": SRC });
    try {
      const { out } = await f.cli("scan");
      expect(out).toMatch(/throw "string"/);
      expect(out).not.toMatch(/throw err\b/);
    } finally {
      f.cleanup();
    }
  });
});
