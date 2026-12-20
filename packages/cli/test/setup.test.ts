import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkCi, readPackageJson } from "../src/doctor.js";
import { detectPackageManager, suggestNamespace, workflowFor } from "../src/setup.js";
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

  it("validates and safely double-quotes workingDirectory and version in workflowFor", () => {
    expect(workflowFor("0.6.0", ".")).not.toContain("working-directory:");
    expect(workflowFor("0.6.0", "packages/api")).toContain('working-directory: "packages/api"\n');
    expect(workflowFor("0.6.0", 'packages/a : b #1 "quoted"')).toContain('working-directory: "packages/a : b #1 \\"quoted\\""\n');

    expect(() => workflowFor("0.6.0", "pkg\n      - name: injected")).toThrow(/control characters/i);
    expect(() => workflowFor("0.6.0", "pkg\rname")).toThrow(/control characters/i);
    expect(() => workflowFor("0.6.0", "pkg\0name")).toThrow(/control characters/i);
    expect(() => workflowFor("0.6.0", "pkg\tname")).toThrow(/control characters/i);
    expect(() => workflowFor("0.6.0", "pkg\x1fname")).toThrow(/control characters/i);
    expect(() => workflowFor("0.6.0", "pkg\x7fname")).toThrow(/control characters/i);

    expect(() => workflowFor("0.6.0\n      - run: evil", ".")).toThrow(/invalid Callsign version/i);
    expect(() => workflowFor("0.6.0 # comment", ".")).toThrow(/invalid Callsign version/i);
    expect(() => workflowFor("", ".")).toThrow(/invalid Callsign version/i);
  });

  it("writes a quoted working-directory for a monorepo subdirectory and checkCi recognizes it", async () => {
    fx = fixture(
      {
        ".git/config": '[remote "origin"]\n  url = https://github.com/acme/repo.git\n',
        ".github/keep": "",
        "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
        "packages/api/package.json": JSON.stringify({ name: "@acme/api" }),
        "packages/api/src/a.ts": SRC,
      },
      null,
    );
    const pkgDir = join(fx.root, "packages/api");
    const r = await fx.cli("--cwd", pkgDir, "setup", "--json");
    expect(r.code).toBe(0);
    expect(r.json.ok).toBe(true);
    expect(r.json.steps.find((s: any) => s.id === "ci")).toMatchObject({ status: "done" });
    expect(fx.read(".github/workflows/callsign.yml")).toContain('working-directory: "packages/api"\n');
    expect(checkCi(pkgDir, readPackageJson(pkgDir)).status).toBe("pass");
    const again = await fx.cli("--cwd", pkgDir, "setup", "--json");
    expect(again.json.steps.find((s: any) => s.id === "ci")).toMatchObject({ status: "skipped" });
  });

  it("safely double-quotes subdirectory names containing spaces and YAML syntax characters", async () => {
    fx = fixture(
      {
        ".git/config": '[remote "origin"]\n  url = https://github.com/acme/repo.git\n',
        ".github/keep": "",
        "packages/app #1/package.json": JSON.stringify({ name: "@acme/app" }),
        "packages/app #1/src/a.ts": SRC,
      },
      null,
    );
    const pkgDir = join(fx.root, "packages/app #1");
    const r = await fx.cli("--cwd", pkgDir, "setup", "--json");
    expect(r.code).toBe(0);
    expect(r.json.ok).toBe(true);
    expect(fx.read(".github/workflows/callsign.yml")).toContain('working-directory: "packages/app #1"\n');
    expect(checkCi(pkgDir, readPackageJson(pkgDir)).status).toBe("pass");
  });

  it.skipIf(process.platform === "win32")("rejects a newline-bearing subdirectory name without writing a workflow", async () => {
    fx = fixture(
      {
        ".git/config": '[remote "origin"]\n  url = https://github.com/acme/repo.git\n',
        ".github/keep": "",
      },
      null,
    );
    const injectedDir = join(fx.root, "pkg\n      - name: canary-injected-step\n        run: echo canary-marker");
    mkdirSync(join(injectedDir, "src"), { recursive: true });
    writeFileSync(join(injectedDir, "package.json"), JSON.stringify({ name: "@acme/injected" }));
    writeFileSync(join(injectedDir, "src", "a.ts"), SRC);

    const r = await fx.cli("--cwd", injectedDir, "setup", "--json");
    expect(r.code).toBe(1);
    expect(r.json.ok).toBe(false);
    expect(r.json.steps.find((s: any) => s.id === "ci")).toMatchObject({ status: "failed", files: [] });
    expect(existsSync(join(fx.root, ".github/workflows/callsign.yml"))).toBe(false);
  });

  it("reuses scan snapshots across setup stages (2 scans when editing files, 1 scan when clean)", async () => {
    fx = fixture({ "package.json": JSON.stringify({ name: "@acme/billing-api" }), "src/a.ts": SRC, ".github/keep": "" }, null);
    const actualScan = await import("../src/scan.js");
    const counts = { scanProject: 0, discoverFiles: 0 };
    vi.resetModules();
    vi.doMock("../src/scan.js", () => ({
      ...actualScan,
      scanProject: (...args: Parameters<typeof actualScan.scanProject>) => {
        counts.scanProject++;
        return actualScan.scanProject(...args);
      },
      discoverFiles: (...args: Parameters<typeof actualScan.discoverFiles>) => {
        counts.discoverFiles++;
        return actualScan.discoverFiles(...args);
      },
    }));
    try {
      const { setup } = await import("../src/setup.js");
      // First run: generate() edits src/a.ts, so setup runs at most 2 scans (pre-generate + post-generate).
      const first = await setup(fx.root, "0.6.0", { ci: "none", agents: false });
      expect(first.ok).toBe(true);
      expect(first.generate?.filesChanged).toEqual(["src/a.ts"]);
      expect(counts.scanProject).toBe(2);

      // Clean re-run: generate() edits 0 source files, so setup runs 1 scan and skips separate discoverFiles().
      counts.scanProject = 0;
      counts.discoverFiles = 0;
      const clean = await setup(fx.root, "0.6.0", { ci: "none", agents: false });
      expect(clean.ok).toBe(true);
      expect(clean.generate?.filesChanged).toEqual([]);
      expect(counts.scanProject).toBe(1);
      expect(counts.discoverFiles).toBe(0);

      // Registry-only rebuild: source files are unchanged, so setup still runs 1 scan while checkProject re-reads the newly written registry from disk.
      rmSync(join(fx.root, ".callsign/errors.json"));
      counts.scanProject = 0;
      counts.discoverFiles = 0;
      const registryOnly = await setup(fx.root, "0.6.0", { ci: "none", agents: false });
      expect(registryOnly.ok).toBe(true);
      expect(registryOnly.generate?.filesChanged).toEqual([]);
      expect(registryOnly.generate?.registry.changed).toBe(true);
      expect(counts.scanProject).toBe(1);
      expect(counts.discoverFiles).toBe(0);
    } finally {
      vi.doUnmock("../src/scan.js");
      vi.resetModules();
    }
  });
});
