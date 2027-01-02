import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanSource } from "../src/scan.js";
import { fixHint } from "../src/hints.js";
import { codesIn, fixture, type Fixture } from "./helpers.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

const open: Fixture[] = [];
const make = (...args: Parameters<typeof fixture>) => {
  const f = fixture(...args);
  open.push(f);
  return f;
};
afterEach(() => {
  while (open.length) open.pop()!.cleanup();
});

describe("// callsign-track directive", () => {
  it("wraps ambiguous throws and rejections, adds ESM import, updates registry, and passes strict check", async () => {
    const fx = make({
      "src/a.ts": [
        "export function run(factory: any, UnknownCtor: any) {",
        "  // callsign-track: factory always returns an Error",
        "  if (factory) throw factory.make();",
        "  if (UnknownCtor) throw new UnknownCtor('boom'); // callsign-track",
        "  /* callsign-track: rejection factory */",
        "  return Promise.reject(factory.rejectErr());",
        "}",
        "",
      ].join("\n"),
    });

    const gen = await fx.cli("generate", "--json");
    expect(gen.code).toBe(0);
    expect(gen.json.assigned).toHaveLength(3);
    expect(gen.json.ambiguous).toHaveLength(0);

    const after = fx.read("src/a.ts");
    expect(after).toContain('import { identify } from "@callsign-dev/runtime";');
    expect(after).toMatch(/throw identify\(factory\.make\(\), "APP-[0-9A-F]{8}"\);/);
    expect(after).toMatch(/throw identify\(new UnknownCtor\('boom'\), "APP-[0-9A-F]{8}"\);/);
    expect(after).toMatch(/Promise\.reject\(identify\(factory\.rejectErr\(\), "APP-[0-9A-F]{8}"\)\);/);

    const codes = codesIn(after);
    expect(codes).toHaveLength(3);
    const registry = JSON.parse(fx.read(".callsign/errors.json"));
    for (const c of codes) expect(registry.errors[c]?.status).toBe("active");

    const chk = await fx.cli("check", "--strict", "--json");
    expect(chk.code).toBe(0);
    expect(chk.json.ok).toBe(true);
    expect(chk.json.summary.ambiguous).toBe(0);
    expect(chk.json.summary.identified).toBe(3);

    // Idempotent re-run: codes and source remain unchanged
    const gen2 = await fx.cli("generate", "--json");
    expect(gen2.code).toBe(0);
    expect(gen2.json.assigned).toHaveLength(0);
    expect(fx.read("src/a.ts")).toBe(after);

    const chk2 = await fx.cli("check", "--strict", "--json");
    expect(chk2.code).toBe(0);
    expect(chk2.json.ok).toBe(true);
  });

  it("inserts CommonJS require for CJS files and @callsign-dev/runtime/next for Next.js projects", async () => {
    const cjsFx = make({
      "src/a.cjs": [
        "const dep = require('node:path');",
        "function f(factory) {",
        "  // callsign-track",
        "  throw factory.make(dep);",
        "}",
        "module.exports = { f };",
        "",
      ].join("\n"),
    });
    const cjsGen = await cjsFx.cli("generate", "--json");
    expect(cjsGen.code).toBe(0);
    expect(cjsGen.json.assigned).toHaveLength(1);
    expect(cjsFx.read("src/a.cjs")).toContain('const { identify } = require("@callsign-dev/runtime");');
    expect((await cjsFx.cli("check", "--strict", "--json")).code).toBe(0);

    const nextFx = make({
      "package.json": JSON.stringify({ name: "app", dependencies: { next: "15.0.0" } }),
      "src/page.ts": [
        "export function load(factory: any) {",
        "  // callsign-track",
        "  throw factory.make();",
        "}",
        "",
      ].join("\n"),
    });
    const nextGen = await nextFx.cli("generate", "--json");
    expect(nextGen.code).toBe(0);
    expect(nextGen.json.assigned).toHaveLength(1);
    expect(nextFx.read("src/page.ts")).toContain('import { identify } from "@callsign-dev/runtime/next";');
    expect((await nextFx.cli("check", "--strict", "--json")).code).toBe(0);
  });

  it("works on held const errors whether // callsign-track is on the declaration or the throw", async () => {
    const fx = make({
      "src/a.ts": [
        "export function a(factory: any) {",
        "  // callsign-track",
        "  const err = factory.make();",
        "  throw err;",
        "}",
        "export function b(factory: any) {",
        "  const err = factory.make();",
        "  // callsign-track",
        "  throw err;",
        "}",
        "",
      ].join("\n"),
    });
    const gen = await fx.cli("generate", "--json");
    expect(gen.code).toBe(0);
    expect(gen.json.assigned).toHaveLength(2);
    expect((await fx.cli("check", "--strict", "--json")).code).toBe(0);

    // Idempotent second run
    const after = fx.read("src/a.ts");
    const gen2 = await fx.cli("generate", "--json");
    expect(gen2.json.assigned).toHaveLength(0);
    expect(fx.read("src/a.ts")).toBe(after);
  });

  it("gives // callsign-ignore precedence when both directives appear", () => {
    const src = [
      "export function f(factory: any) {",
      "  // callsign-ignore",
      "  if (factory) throw factory.a(); // callsign-track",
      "  // callsign-track",
      "  throw factory.b(); // callsign-ignore",
      "}",
    ].join("\n");
    const scan = scanSource("src/a.ts", src);
    expect(scan.sites).toHaveLength(0);
    expect(scan.ambiguous).toHaveLength(0);
    expect(scan.throws.map((t) => t.skipKind)).toEqual(["ignored", "ignored"]);
  });

  it("does not auto-wrap primitive throws or plain rethrows and preserves throw accounting", async () => {
    const fx = make({
      "src/a.ts": [
        "export function f(fn: () => void) {",
        "  try {",
        "    fn();",
        "  } catch (err) {",
        "    // callsign-track",
        "    throw err;",
        "  }",
        "  // callsign-track",
        '  throw "plain string";',
        "}",
        "",
      ].join("\n"),
    });
    const scan = await fx.cli("scan", "--json");
    expect(scan.code).toBe(0);
    expect(scan.json.errorLocations).toBe(0);
    expect(scan.json.throws.map((t: { outcome: string; skipKind: string }) => [t.outcome, t.skipKind])).toEqual([
      ["skipped", "rethrow"],
      ["skipped", "primitive"],
    ]);

    const before = fx.read("src/a.ts");
    const gen = await fx.cli("generate", "--json");
    expect(gen.code).toBe(0);
    expect(gen.json.assigned).toHaveLength(0);
    expect(fx.read("src/a.ts")).toBe(before);
  });

  it("keeps existing hand-wrapped 2-argument identify() calls backward compatible", async () => {
    const fx = make({
      "src/a.ts": [
        'import { identify } from "@callsign-dev/runtime";',
        "export function f(factory: any) {",
        '  throw identify(factory.make(), "APP-5C0FFEE1");',
        "}",
        "",
      ].join("\n"),
    });
    const gen = await fx.cli("generate", "--json");
    expect(gen.code).toBe(0);
    expect(gen.json.preserved).toBe(1);
    const chk = await fx.cli("check", "--strict", "--json");
    expect(chk.code).toBe(0);
    expect(chk.json.ok).toBe(true);
  });
});

describe("incomplete and non-static identify() detection", () => {
  for (const [label, call] of [
    ["1-argument identify(expr)", "identify(factory.make())"],
    ["empty-string identify(expr, '')", 'identify(factory.make(), "")'],
    ["dynamic code identify(expr, codeVar)", "identify(factory.make(), codeVar)"],
    ["0-argument identify()", "identify()"],
  ] as const) {
    it(`fails check --strict with invalid-identifier on ${label}`, async () => {
      const fx = make({
        "src/a.ts": [
          'import { identify } from "@callsign-dev/runtime";',
          "export function f(factory: any, codeVar: string) {",
          `  throw ${call};`,
          "}",
          "",
        ].join("\n"),
      });

      const chk = await fx.cli("check", "--strict", "--json");
      expect(chk.code).toBe(1);
      expect(chk.json.ok).toBe(false);
      const invalidIssues = chk.json.issues.filter((i: { type: string }) => i.type === "invalid-identifier");
      expect(invalidIssues).toHaveLength(1);
      expect(invalidIssues[0].fix.action).toBe("replace-invalid-identifier");
      expect(invalidIssues[0].fix.instructions).toContain("// callsign-track");
      expect(invalidIssues[0].fix.instructions).toMatch(/never invent a code/i);
      expect(chk.json.summary.throws.registered).toBe(0);
    });
  }
});

describe("wording consistency across hints, CLI surfaces, and skills", () => {
  it("never instructs users to wrap with identify() by hand or invent codes", async () => {
    const unresolvedHint = fixHint(
      { type: "unresolved-error", file: "src/a.ts", line: 1, message: "ambiguous" },
      { registryFile: ".callsign/errors.json", baselineFile: ".callsign/baseline.json" },
    );
    expect(unresolvedHint.instructions).toContain("// callsign-track");
    expect(unresolvedHint.instructions).toContain("callsign generate");
    expect(unresolvedHint.instructions).toContain("// callsign-ignore");
    expect(unresolvedHint.instructions).not.toMatch(/wrap it by hand with identify/i);

    const invalidHint = fixHint(
      { type: "invalid-identifier", file: "src/a.ts", line: 1, code: "", message: "invalid" },
      { registryFile: ".callsign/errors.json", baselineFile: ".callsign/baseline.json" },
    );
    expect(invalidHint.instructions).toContain("// callsign-track");
    expect(invalidHint.instructions).toMatch(/never invent a code/i);

    const fx = make({
      "src/a.ts": "export function f(factory: any) { throw factory.make(); }\n",
    });
    const initRes = await fx.cli("init", "--json");
    expect(initRes.json.advice.nextSteps.join("\n")).toContain("// callsign-track");
    expect(initRes.json.advice.nextSteps.join("\n")).not.toMatch(/wrap it with `identify\(\)`/i);

    const docRes = await fx.cli("doctor", "--json");
    const ambCheck = docRes.json.checks.find((c: { id: string }) => c.id === "ambiguous");
    expect(ambCheck.fix.instructions).toContain("// callsign-track");
    expect(ambCheck.fix.instructions).not.toMatch(/wrap them with identify\(\)/i);

    const scanText = await fx.cli("scan");
    expect(scanText.out).toContain("// callsign-track");
    expect(scanText.out).not.toMatch(/wrap with identify\(\) by hand/i);

    const skillMd = readFileSync(resolve(REPO_ROOT, "skills/callsign/SKILL.md"), "utf8");
    expect(skillMd).toContain("// callsign-track");
    expect(skillMd).not.toMatch(/wrap it by hand with `identify\(\)`/i);

    const checkIssuesMd = readFileSync(resolve(REPO_ROOT, "skills/callsign/references/check-issues.md"), "utf8");
    expect(checkIssuesMd).toContain("// callsign-track");
    expect(checkIssuesMd).not.toMatch(/wrap it with `identify\(\)` by hand/i);
  });
});
