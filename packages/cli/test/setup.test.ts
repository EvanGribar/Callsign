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

  it("keeps an existing namespace when --namespace is omitted, appends to CLAUDE.md, and rejects conflicting --namespace", async () => {
    fx = fixture({ "package.json": "{}", "src/a.ts": SRC, "CLAUDE.md": "# Notes\n" });
    const conflict = await fx.cli("setup", "--namespace", "OTHER", "--json");
    expect(conflict.code).toBe(2);
    expect(conflict.json.error.type).toBe("config-invalid");
    expect(conflict.json.error.message).toContain("APP");
    expect(conflict.json.error.message).toContain("OTHER");

    const r = await fx.cli("setup", "--json");
    expect(r.code).toBe(0);
    expect(r.json.namespace).toBe("APP");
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

  it("writes one root CI workflow without working-directory for workspace packages, passing doctor checkCi in both", async () => {
    fx = fixture(
      {
        ".git/config": '[remote "origin"]\n  url = https://github.com/acme/repo.git\n',
        "package.json": JSON.stringify({ name: "monorepo", private: true, workspaces: ["apps/*"] }),
        "apps/web/package.json": JSON.stringify({ name: "@acme/web" }),
        "apps/web/src/a.ts": SRC,
        "apps/api/package.json": JSON.stringify({ name: "@acme/api" }),
        "apps/api/src/b.ts": SRC,
      },
      null,
    );
    const web = await fx.cli("--cwd", join(fx.root, "apps/web"), "setup", "--json");
    expect(web.code).toBe(0);
    expect(web.json.namespace).toBe("WEB");
    expect(web.json.steps.find((s: any) => s.id === "ci")).toMatchObject({ status: "done" });

    const yml = fx.read(".github/workflows/callsign.yml");
    expect(yml).toMatch(/uses: EvanGribar\/Callsign@v\d+\.\d+\.\d+/);
    expect(yml).not.toContain("working-directory:");

    const api = await fx.cli("--cwd", join(fx.root, "apps/api"), "setup", "--json");
    expect(api.code).toBe(0);
    expect(api.json.namespace).toBe("API");
    expect(api.json.steps.find((s: any) => s.id === "ci")).toMatchObject({ status: "skipped" });
    expect(api.json.steps.find((s: any) => s.id === "ci").message).toContain("CI already runs callsign check");

    const docWeb = await fx.cli("--cwd", join(fx.root, "apps/web"), "doctor", "--json");
    expect(docWeb.json.checks.find((c: any) => c.id === "ci").status).toBe("pass");
    const docApi = await fx.cli("--cwd", join(fx.root, "apps/api"), "doctor", "--json");
    expect(docApi.json.checks.find((c: any) => c.id === "ci").status).toBe("pass");
  });

  it("lists created CI and agent files dynamically in printSetup commit guidance", async () => {
    fx = fixture({ "package.json": JSON.stringify({ name: "@acme/web" }), "src/a.ts": SRC, ".github/keep": "" }, null);
    const out = (await fx.cli("setup")).out;
    expect(out).toContain("callsign.config.json");
    expect(out).toContain(".callsign/errors.json");
    expect(out).toContain(".github/workflows/callsign.yml");
    expect(out).toContain("AGENTS.md");
    expect(out).toContain("the source changes");

    // Re-running when nothing changes reports nothing changed.
    const again = (await fx.cli("setup")).out;
    expect(again).toContain("Nothing changed; everything is already set up.");
  });

  it("includes CLAUDE.md in printSetup commit guidance when CLAUDE.md is updated", async () => {
    fx = fixture({ "package.json": "{}", "src/a.ts": SRC, "CLAUDE.md": "# Notes\n" }, null);
    const out = (await fx.cli("setup", "--ci", "none")).out;
    expect(out).toContain("CLAUDE.md");
    expect(out).not.toContain(".github/workflows/callsign.yml");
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
