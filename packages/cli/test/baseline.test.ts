import { afterEach, describe, expect, it } from "vitest";
import { fixture, type Fixture } from "./helpers.js";

let fx: Fixture | undefined;
afterEach(() => {
  fx?.cleanup();
  fx = undefined;
});

const CONFIG = { namespace: "APP", include: ["src/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"] };
const OLD = `export function f(x: any) {\n  if (x) throw x.makeError();\n  throw new Error("plain");\n}\n`;

describe("baseline enforcement", () => {
  it("allows recorded locations and fails on new ones", async () => {
    fx = fixture({ "src/a.ts": OLD }, { ...CONFIG, enforcement: "baseline" });
    await fx.cli("generate");

    const missing = await fx.cli("check", "--json");
    expect(missing.code).toBe(1);
    expect(missing.json.issues).toEqual([
      expect.objectContaining({
        type: "baseline-missing",
        fix: expect.objectContaining({
          action: "record-baseline",
          command: "callsign baseline --json",
          autoFixable: false,
        }),
      }),
    ]);

    const recorded = await fx.cli("baseline", "--json");
    expect(recorded.json).toMatchObject({
      ok: true,
      changed: true,
      entries: 1,
      added: [{ file: "src/a.ts", symbol: "f", expression: "x.makeError()" }],
      removed: [],
    });
    expect(JSON.parse(fx.read(".callsign/baseline.json"))).toEqual({
      version: 1,
      entries: [{ file: "src/a.ts", symbol: "f", expression: "x.makeError()" }],
    });

    const passing = await fx.cli("check", "--json");
    expect(passing.json).toMatchObject({
      ok: true,
      enforcement: "baseline",
      strict: true,
      baseline: { file: ".callsign/baseline.json", entries: 1, covered: 1, stale: 0 },
    });
    expect((await fx.cli("check")).out).toMatch(/1 ambiguous locations allowed by the baseline/);

    // Moving the location to another line keeps it covered: entries have no line numbers.
    fx.write("src/a.ts", `// header\n\n${fx.read("src/a.ts")}`);
    expect((await fx.cli("check", "--json")).json.ok).toBe(true);

    // A new ambiguous location fails, even an identical copy in the same function.
    fx.write(
      "src/a.ts",
      fx
        .read("src/a.ts")
        .replace("  if (x) throw x.makeError();", "  if (x) throw x.makeError();\n  if (!x) throw x.makeError();"),
    );
    fx.write("src/b.ts", `export const g = (y: any) => { throw y.wrap(); };\n`);
    const failing = await fx.cli("check", "--json");
    expect(failing.code).toBe(1);
    expect(failing.json.autoFixable).toBe(false);
    expect(failing.json.issues.map((i: any) => [i.type, i.file, i.expression])).toEqual([
      ["unresolved-error", "src/a.ts", "x.makeError()"],
      ["unresolved-error", "src/b.ts", "y.wrap()"],
    ]);
    expect(failing.json.issues[0].fix.action).toBe("resolve-unresolved-error");
  });

  it("reports fixed locations as stale, and --prune removes only those", async () => {
    fx = fixture({ "src/a.ts": OLD, "src/b.ts": `export function g(y: any) {\n  throw y.wrap();\n}\n` }, CONFIG);
    await fx.cli("generate");
    await fx.cli("baseline");

    // Fix one location, add a new one elsewhere.
    fx.write("src/b.ts", `export function g(y: any) {\n  throw new Error("fixed");\n}\n`);
    fx.write("src/c.ts", `export const h = (z: any) => { throw z.other(); };\n`);
    await fx.cli("generate");

    const r = await fx.cli("check", "--baseline", "--json");
    expect(r.json.issues.map((i: any) => i.type).sort()).toEqual(["baseline-stale", "unresolved-error"]);
    const stale = r.json.issues.find((i: any) => i.type === "baseline-stale");
    expect(stale).toMatchObject({
      file: "src/b.ts",
      symbol: "g",
      expression: "y.wrap()",
      fix: { action: "prune-baseline", command: "callsign baseline --prune --json", autoFixable: true },
    });

    const pruned = await fx.cli("baseline", "--prune", "--json");
    expect(pruned.json).toMatchObject({
      prune: true,
      added: [],
      removed: [{ file: "src/b.ts", expression: "y.wrap()" }],
      entries: 1,
    });

    const after = await fx.cli("check", "--baseline", "--json");
    expect(after.json.issues.map((i: any) => [i.type, i.file])).toEqual([["unresolved-error", "src/c.ts"]]);
  });

  it("--prune does not create a baseline file when none exists", async () => {
    fx = fixture({ "src/a.ts": OLD }, CONFIG);
    const r = await fx.cli("baseline", "--prune", "--json");
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ ok: true, prune: true, changed: false, entries: 0, added: [], removed: [] });
    expect(() => fx!.read(".callsign/baseline.json")).toThrow();
  });

  it("--dry-run writes nothing", async () => {
    fx = fixture({ "src/a.ts": OLD }, CONFIG);
    const r = await fx.cli("baseline", "--dry-run", "--json");
    expect(r.json).toMatchObject({ dryRun: true, changed: true, entries: 1 });
    expect(() => fx!.read(".callsign/baseline.json")).toThrow();
  });

  it("reports an unreadable baseline instead of ignoring it", async () => {
    fx = fixture({ "src/a.ts": OLD }, { ...CONFIG, enforcement: "baseline", baseline: "ci/baseline.json" });
    await fx.cli("generate");
    fx.write("ci/baseline.json", "{ nope");
    const r = await fx.cli("check", "--json");
    expect(r.json.issues).toEqual([
      expect.objectContaining({
        type: "baseline-invalid",
        file: "ci/baseline.json",
        fix: expect.objectContaining({ action: "restore-baseline" }),
      }),
    ]);
    expect((await fx.cli("baseline", "--json")).code).toBe(2);
  });
});

describe("enforcement levels in the config", () => {
  it("treats strict: true as enforcement strict, and rejects a conflict", async () => {
    fx = fixture({ "src/a.ts": OLD }, { ...CONFIG, strict: true });
    await fx.cli("generate");
    expect((await fx.cli("check", "--json")).json).toMatchObject({ ok: false, enforcement: "strict", strict: true });

    fx.write("callsign.config.json", JSON.stringify({ ...CONFIG, strict: true, enforcement: "baseline" }));
    const bad = await fx.cli("check", "--json");
    expect(bad.code).toBe(2);
    expect(bad.json.error.type).toBe("config-invalid");
  });

  it("flags override the config, and --strict with --baseline is an error", async () => {
    fx = fixture({ "src/a.ts": OLD }, { ...CONFIG, enforcement: "strict" });
    await fx.cli("generate");
    await fx.cli("baseline");
    expect((await fx.cli("check", "--baseline", "--json")).json).toMatchObject({ ok: true, enforcement: "baseline" });
    expect((await fx.cli("check", "--json")).json).toMatchObject({ ok: false, enforcement: "strict" });
    expect((await fx.cli("check", "--strict", "--baseline", "--json")).code).toBe(2);

    fx.write("callsign.config.json", JSON.stringify({ ...CONFIG }));
    expect((await fx.cli("check", "--json")).json).toMatchObject({
      ok: true,
      enforcement: "default",
      strict: false,
      baseline: null,
    });
  });
});
