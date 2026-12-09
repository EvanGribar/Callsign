import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectPackageManager, suggestNamespace } from "../src/setup.js";
import { fixture, type Fixture } from "./helpers.js";

let fx: Fixture;
afterEach(() => fx?.cleanup());

const SRC = `export function a() {\n  throw new Error("a");\n}\n`;

describe("callsign setup", () => {
  it("goes from a bare project to a passing check in one command", async () => {
    fx = fixture({ "package.json": JSON.stringify({ name: "@acme/billing-api" }), "pnpm-lock.yaml": "", "src/a.ts": SRC, ".github/keep": "" }, null);
    const r = await fx.cli("setup", "--json");
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ ok: true, namespace: "BILLINGAPI", packageManager: "pnpm" });
    expect(r.json.steps.map((s: any) => [s.id, s.status])).toEqual([["config", "done"], ["generate", "done"], ["ci", "done"], ["agents", "done"]]);
    expect(fx.read("src/a.ts")).toMatch(/identify\(new Error\("a"\), "BILLINGAPI-[0-9A-F]{8}"\)/);
    expect(fx.read(".github/workflows/callsign.yml")).toMatch(/uses: EvanGribar\/Callsign@v\d+\.\d+\.\d+/);
    const agents = fx.read("AGENTS.md");
    expect(agents).toContain("## Error codes (Callsign)");
    expect(agents).toContain("pnpm exec callsign inspect");
    expect(agents).not.toContain("npx --no --");
    expect((await fx.cli("check", "--json")).code).toBe(0);
    expect((await fx.cli("doctor", "--json")).json.checks.filter((c: any) => c.status === "warn" && ["ci", "agents"].includes(c.id))).toEqual([]);
  });

  it("is safe to run again and changes nothing", async () => {
    fx = fixture({ "package.json": "{}", "src/a.ts": SRC, ".github/keep": "" }, null);
    await fx.cli("setup", "--json");
    const before = [fx.read("src/a.ts"), fx.read("AGENTS.md"), fx.read(".callsign/errors.json"), fx.read(".github/workflows/callsign.yml")];
    const again = (await fx.cli("setup", "--json")).json;
    expect(again.ok).toBe(true);
    expect(again.steps.every((s: any) => s.status === "skipped")).toBe(true);
    expect([fx.read("src/a.ts"), fx.read("AGENTS.md"), fx.read(".callsign/errors.json"), fx.read(".github/workflows/callsign.yml")]).toEqual(before);
  });

  it("keeps an existing namespace and appends to an existing CLAUDE.md", async () => {
    fx = fixture({ "package.json": "{}", "src/a.ts": SRC, "CLAUDE.md": "# Notes\n" });
    const r = (await fx.cli("setup", "--namespace", "OTHER", "--json")).json;
    expect(r.namespace).toBe("APP");
    expect(fx.read("CLAUDE.md")).toMatch(/^# Notes\n\n## Error codes \(Callsign\)/);
  });

  it("does not write a GitHub workflow outside GitHub, and says what to add instead", async () => {
    fx = fixture({ "package.json": "{}", "src/a.ts": SRC }, null);
    const r = (await fx.cli("setup", "--json")).json;
    expect(r.steps.find((s: any) => s.id === "ci")).toMatchObject({ status: "skipped" });
    expect(r.nextSteps.join("\n")).toContain("callsign check");
  });

  it("honors --ci none and --no-agents", async () => {
    fx = fixture({ "package.json": "{}", "src/a.ts": SRC, ".github/keep": "" }, null);
    await fx.cli("setup", "--ci", "none", "--no-agents", "--json");
    expect(() => fx.read(".github/workflows/callsign.yml")).toThrow();
    expect(() => fx.read("AGENTS.md")).toThrow();
  });

  it("recommends strict or baseline for unproven throws and lists framework wiring still to do", async () => {
    fx = fixture(
      { "package.json": JSON.stringify({ dependencies: { express: "^5" } }), "src/a.ts": `export function f(C: new (m: string) => Error) {\n  throw new C("x");\n}\n` },
      null,
    );
    const r = (await fx.cli("setup", "--json")).json;
    expect(r.ok).toBe(true);
    expect(r.init.advice.recommended).toBe("strict");
    expect(r.nextSteps.join("\n")).toContain("@callsign/runtime/express");
    expect((await fx.cli("setup")).out).toContain("What is left");
  });

  it("asks for one setup per package at a workspace root", async () => {
    fx = fixture({ "package.json": JSON.stringify({ workspaces: ["packages/*"] }), "packages/api/package.json": JSON.stringify({ name: "@acme/api" }), "packages/api/src/a.ts": SRC }, null);
    const r = await fx.cli("setup", "--json");
    expect(r.code).toBe(2);
    expect(r.json.error.details[0]).toBe("callsign --cwd packages/api setup --namespace API");
    expect((await fx.cli("--cwd", join(fx.root, "packages/api"), "setup", "--json")).code).toBe(0);
  });

  it("makes valid namespaces from package names and detects package managers", () => {
    expect(suggestNamespace("@acme/billing-api")).toBe("BILLINGAPI");
    expect(suggestNamespace("my-very-long-service-name")).toBe("MYVERYLONG");
    expect(suggestNamespace("3d")).toBeNull();
    expect(suggestNamespace(undefined)).toBeNull();
    fx = fixture({ "yarn.lock": "" }, null);
    expect(detectPackageManager(fx.root).runner).toBe("yarn callsign");
  });
});
