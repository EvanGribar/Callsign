/**
 * Format versions (docs/compatibility.md, "Changing a file format"): a file from a newer Callsign
 * is refused with a message that says to upgrade, and never rewritten.
 */
import { afterEach, describe, expect, it } from "vitest";
import { fixture, type Fixture } from "./helpers.js";

const SRC = { "src/a.ts": `export function a() {\n  throw new Error("one");\n}\n` };
let fx: Fixture;
afterEach(() => fx?.cleanup());

describe("a file written by a newer Callsign", () => {
  it("is refused in the registry, and generate leaves it untouched", async () => {
    fx = fixture(SRC);
    await fx.cli("generate");
    const future = fx.read(".callsign/errors.json").replace('"schemaVersion": 1', '"schemaVersion": 3');
    fx.write(".callsign/errors.json", future);

    const check = await fx.cli("check", "--json");
    expect(check.code).toBe(1);
    const issue = check.json.issues.find((i: any) => i.type === "registry-invalid");
    expect(issue.message).toMatch(/newer Callsign/);
    expect(issue.fix.action).toBe("restore-registry");

    const gen = await fx.cli("generate", "--json");
    expect(gen.code).toBe(2);
    expect(JSON.stringify(gen.json.error)).toMatch(/upgrade Callsign/);
    expect(fx.read(".callsign/errors.json")).toBe(future);
  });

  it("is refused in a manifest", async () => {
    fx = fixture(SRC);
    await fx.cli("generate");
    await fx.cli("manifest", "--release", "1.0.0", "--out", "m.json");
    fx.write("m.json", fx.read("m.json").replace('"schemaVersion": 1', '"schemaVersion": 3'));
    const r = await fx.cli("diff", "m.json", "current", "--json");
    expect(r.code).toBe(2);
    expect(JSON.stringify(r.json.error)).toMatch(/newer Callsign/);
  });

  it("is refused in a baseline", async () => {
    fx = fixture(
      { "src/b.ts": `export function b(x: any) {\n  throw x.make();\n}\n` },
      { namespace: "APP", include: ["src/**/*.ts"], enforcement: "baseline" },
    );
    await fx.cli("generate");
    await fx.cli("baseline");
    fx.write(".callsign/baseline.json", fx.read(".callsign/baseline.json").replace('"version": 1', '"version": 2'));
    const r = await fx.cli("check", "--json");
    expect(r.code).toBe(1);
    const issue = r.json.issues.find((i: any) => i.type === "baseline-invalid");
    expect(issue.message).toMatch(/newer Callsign/);
  });

  it("an old or malformed version is not mistaken for a newer one", async () => {
    fx = fixture(SRC);
    await fx.cli("generate");
    fx.write(
      ".callsign/errors.json",
      fx.read(".callsign/errors.json").replace('"schemaVersion": 1', '"schemaVersion": 0'),
    );
    const r = await fx.cli("check", "--json");
    const issue = r.json.issues.find((i: any) => i.type === "registry-invalid");
    expect(issue.message).toMatch(/no longer reads/);
  });
});
