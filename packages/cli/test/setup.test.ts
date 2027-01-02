import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderAgentsSnippet } from "../src/agents-snippet.js";
import { checkCi, readPackageJson } from "../src/doctor.js";
import { detectLanguages } from "../src/languages/detect.js";
import { detectCliRunner, suggestNamespace, workflowFor } from "../src/setup.js";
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
    expect(agents).toContain("BILLINGAPI-8F29C2A1");
    expect(agents).toContain("pnpm exec callsign context <code> --json");
    expect(agents).toContain("pnpm exec callsign inspect <code> --json");
    expect(agents.indexOf("pnpm exec callsign context")).toBeLessThan(agents.indexOf("pnpm exec callsign inspect"));
    expect(agents).not.toContain("npx --no --");
    expect((await fx.cli("check", "--json")).code).toBe(0);
    expect((await fx.cli("doctor", "--json")).json.checks.filter((c: any) => c.status === "warn" && ["ci", "agents"].includes(c.id))).toEqual([]);
  });

  it("leaves the release installer alone when it was downloaded into the project", async () => {
    const installer = `const fail = (m) => {\n  throw new Error("install failed");\n};\nfail();\n`;
    fx = fixture({ "package.json": "{}", "src/a.ts": SRC, "callsign-install.mjs": installer }, null);
    expect((await fx.cli("setup", "--json")).code).toBe(0);
    expect(fx.read("callsign-install.mjs")).toBe(installer);
    expect(fx.read("src/a.ts")).toContain("identify(");
    const registry = fx.read(".callsign/errors.json");
    expect(registry).toContain("src/a.ts");
    expect(registry).not.toContain("callsign-install.mjs");
  });

  it("keeps passing where an older version gave the installer codes, until the file is deleted", async () => {
    fx = fixture({ "package.json": "{}", "src/a.ts": SRC, "old.mjs": SRC }, null);
    await fx.cli("setup", "--json");
    // What 1.0.0 left behind: a coded installer, registered as active.
    fx.write("callsign-install.mjs", fx.read("old.mjs"));
    rmSync(join(fx.root, "old.mjs"));
    fx.write(".callsign/errors.json", fx.read(".callsign/errors.json").replace('"old.mjs"', '"callsign-install.mjs"'));
    expect((await fx.cli("check", "--json")).code).toBe(0);

    rmSync(join(fx.root, "callsign-install.mjs"));
    expect((await fx.cli("generate", "--json")).code).toBe(0);
    expect((await fx.cli("check", "--json")).code).toBe(0);
    fx.write("callsign-install.mjs", SRC);
    expect((await fx.cli("check", "--json")).code).toBe(0);
    await fx.cli("generate", "--json");
    expect(fx.read("callsign-install.mjs")).toBe(SRC);
  });

  it("retires the old codes when setup runs again from a freshly downloaded installer", async () => {
    fx = fixture({ "package.json": "{}", "src/a.ts": SRC, "old.mjs": SRC }, null);
    await fx.cli("setup", "--json");
    rmSync(join(fx.root, "old.mjs"));
    fx.write(".callsign/errors.json", fx.read(".callsign/errors.json").replace('"old.mjs"', '"callsign-install.mjs"'));
    fx.write("callsign-install.mjs", SRC);

    expect((await fx.cli("setup", "--json")).code).toBe(0);
    expect(fx.read("callsign-install.mjs")).toBe(SRC);
    rmSync(join(fx.root, "callsign-install.mjs"));
    expect((await fx.cli("check", "--json")).code).toBe(0);
  });

  it("does not count the release installer as project JavaScript", async () => {
    fx = fixture({ "app.py": `def a():\n    raise ValueError("a")\n`, "callsign-install.mjs": `throw new Error("x");\n` }, null);
    expect(detectLanguages(fx.root).map((l) => l.id)).toEqual(["python"]);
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
    expect(r.nextSteps.join("\n")).toContain("@callsign-dev/runtime/express");
    expect((await fx.cli("setup")).out).toContain("What is left");
  });

  it("orchestrates workspace setup at a monorepo root with shared root config and extends: //", async () => {
    fx = fixture(
      {
        "package.json": JSON.stringify({ name: "acme", private: true, workspaces: ["packages/*"] }),
        "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n",
        "pnpm-lock.yaml": "",
        ".github/keep": "",
        "packages/api/package.json": JSON.stringify({ name: "@acme/api" }),
        "packages/api/src/a.ts": SRC,
        "packages/web/package.json": JSON.stringify({ name: "@acme/web" }),
        "packages/web/src/b.ts": SRC,
        "packages/docs/package.json": JSON.stringify({ name: "@acme/docs" }),
        "packages/docs/README.md": "# Docs only\n",
      },
      null,
    );
    const r = await fx.cli("setup", "--json");
    expect(r.code).toBe(0);
    expect(r.json.ok).toBe(true);
    expect(r.json.workspace.source).toBe("pnpm-workspace.yaml");
    expect(r.json.workspaces.map((w: any) => [w.dir, w.namespace, w.configCreated])).toEqual([
      ["packages/api", "API", true],
      ["packages/web", "WEB", true],
    ]);
    // Root config has shared defaults and no namespace
    const rootCfg = JSON.parse(fx.read("callsign.config.json"));
    expect(rootCfg.namespace).toBeUndefined();
    expect(rootCfg.exclude).toEqual(["**/*.test.*", "**/*.spec.*"]);
    // Package configs are thin and extend "//"
    expect(JSON.parse(fx.read("packages/api/callsign.config.json"))).toEqual({ extends: "//", namespace: "API" });
    expect(JSON.parse(fx.read("packages/web/callsign.config.json"))).toEqual({ extends: "//", namespace: "WEB" });
    // Package with no scannable source files is skipped
    expect(existsSync(join(fx.root, "packages/docs/callsign.config.json"))).toBe(false);
    // One root CI workflow and one root AGENTS.md
    expect(fx.read(".github/workflows/callsign.yml")).not.toContain("working-directory:");
    expect(fx.read("AGENTS.md")).toContain("## Error codes (Callsign)");
    // Check passes at root with zero conflicts
    const checked = await fx.cli("check", "--json");
    expect(checked.code).toBe(0);
    expect(checked.json.summary.projects).toBe(2);

    // Re-running setup is idempotent and does not overwrite configs or change namespaces
    const again = await fx.cli("setup", "--json");
    expect(again.code).toBe(0);
    expect(again.json.ok).toBe(true);
    expect(again.json.steps.every((s: any) => s.status === "skipped")).toBe(true);
    expect(again.json.workspaces.every((w: any) => w.configCreated === false)).toBe(true);
  });

  it("resolves colliding auto-suggested namespaces deterministically during root setup", async () => {
    fx = fixture(
      {
        "package.json": JSON.stringify({ workspaces: ["apps/*", "services/*"] }),
        "apps/api/package.json": JSON.stringify({ name: "@acme/api" }),
        "apps/api/src/a.ts": SRC,
        "services/api/package.json": JSON.stringify({ name: "@other/api" }),
        "services/api/src/a.ts": SRC,
        "services/billing-api/package.json": JSON.stringify({ name: "@acme/billing-api" }),
        "services/billing-api/src/a.ts": SRC,
        "apps/billing-api/package.json": JSON.stringify({ name: "@other/billing-api" }),
        "apps/billing-api/src/a.ts": SRC,
      },
      null,
    );
    const r = await fx.cli("setup", "--ci", "none", "--no-agents", "--json");
    expect(r.code).toBe(0);
    expect(r.json.ok).toBe(true);
    expect(r.json.workspaces.map((w: any) => [w.dir, w.namespace])).toEqual([
      ["apps/api", "API"],
      ["apps/billing-api", "BILLINGAPI"],
      ["services/api", "API2"],
      ["services/billing-api", "BILLINGAP2"],
    ]);
    const checked = await fx.cli("check", "--json");
    expect(checked.code).toBe(0);
    expect(checked.json.issues).toEqual([]);
  });

  it("preserves --single-project at a workspace root and keeps human output readable", async () => {
    fx = fixture(
      {
        "package.json": JSON.stringify({ name: "@acme/mono", workspaces: ["packages/*"] }),
        "packages/api/package.json": JSON.stringify({ name: "@acme/api" }),
        "packages/api/src/a.ts": SRC,
      },
      null,
    );
    const r = await fx.cli("setup", "--single-project", "--ci", "none", "--no-agents", "--json");
    expect(r.code).toBe(0);
    expect(r.json.ok).toBe(true);
    expect(r.json.namespace).toBe("MONO");
    expect(r.json.workspaces).toBeUndefined();
    expect(existsSync(join(fx.root, "packages/api/callsign.config.json"))).toBe(false);
    // Re-running without --single-project keeps single-project mode intact
    const again = await fx.cli("setup", "--ci", "none", "--no-agents", "--json");
    expect(again.code).toBe(0);
    expect(again.json.namespace).toBe("MONO");
    expect(again.json.workspaces).toBeUndefined();
  });

  it("sets up Lerna, Nx, and Rush monorepos from the root", async () => {
    fx = fixture(
      {
        "nx.json": JSON.stringify({}),
        "apps/web/project.json": JSON.stringify({ name: "web" }),
        "apps/web/src/a.ts": SRC,
        "libs/core/project.json": JSON.stringify({ name: "core" }),
        "libs/core/src/b.ts": SRC,
      },
      null,
    );
    const text = await fx.cli("setup", "--ci", "none", "--no-agents");
    expect(text.code).toBe(0);
    expect(text.out).toContain("Callsign setup (workspace: 2 packages)");
    expect(text.out).toContain("apps/web (WEB)");
    expect(text.out).toContain("libs/core (CORE)");
    expect((await fx.cli("check", "--json")).code).toBe(0);
  });

  it("passes callsign doctor workspace, cli, and runtime checks across all packages after root setup", async () => {
    const cliVersion = (await import("../src/cli.js")).VERSION;
    fx = fixture(
      {
        ".git/config": '[remote "origin"]\n  url = https://github.com/acme/repo.git\n',
        ".github/keep": "",
        "package.json": JSON.stringify({
          name: "acme",
          private: true,
          workspaces: ["packages/*"],
          devDependencies: { "@callsign-dev/cli": `https://example.test/callsign-cli-${cliVersion}.tgz` },
        }),
        "node_modules/@callsign-dev/cli/package.json": JSON.stringify({ name: "@callsign-dev/cli", version: cliVersion }),
        "node_modules/@callsign-dev/runtime/package.json": JSON.stringify({ name: "@callsign-dev/runtime", version: cliVersion }),
        "packages/api/package.json": JSON.stringify({
          name: "@acme/api",
          dependencies: { "@callsign-dev/runtime": `https://example.test/callsign-runtime-${cliVersion}.tgz` },
        }),
        "packages/api/src/a.ts": SRC,
        "packages/web/package.json": JSON.stringify({
          name: "@acme/web",
          dependencies: { "@callsign-dev/runtime": `https://example.test/callsign-runtime-${cliVersion}.tgz` },
        }),
        "packages/web/src/b.ts": SRC,
      },
      null,
    );
    const s = await fx.cli("setup", "--json");
    expect(s.code).toBe(0);
    expect(s.json.ok).toBe(true);

    const d = await fx.cli("doctor", "--json");
    expect(d.code).toBe(0);
    expect(d.json.ok).toBe(true);
    expect(d.json.workspaces).toHaveLength(2);
    for (const wsReport of d.json.workspaces) {
      expect(wsReport.ok).toBe(true);
      for (const id of ["workspace", "cli", "runtime", "check", "ci", "agents"]) {
        expect(wsReport.checks.find((c: any) => c.id === id)?.status, `${wsReport.dir} ${id}`).toBe("pass");
      }
    }
  });

  it("prints detected local runner commands in setup text output for workspace root and package setup", async () => {
    fx = fixture(
      {
        ".git/HEAD": "ref: refs/heads/main\n",
        "package.json": JSON.stringify({ name: "root", private: true }),
        "pnpm-lock.yaml": "",
        "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n",
        "packages/api/package.json": JSON.stringify({ name: "@acme/api" }),
        "packages/api/src/a.ts": SRC,
      },
      null,
    );
    const wsText = await fx.cli("setup");
    expect(wsText.code).toBe(0);
    expect(wsText.out).toContain("Run `pnpm exec callsign doctor` for the full list.");

    const pkgText = await fx.cli("--cwd", join(fx.root, "packages/api"), "setup");
    expect(pkgText.code).toBe(0);
    expect(pkgText.out).toContain("Run `pnpm exec callsign doctor` for the full list.");
  });

  it("makes valid namespaces from package names and detects package managers", () => {
    expect(suggestNamespace("@acme/billing-api")).toBe("BILLINGAPI");
    expect(suggestNamespace("my-very-long-service-name")).toBe("MYVERYLONG");
    expect(suggestNamespace("3d")).toBeNull();
    expect(suggestNamespace(undefined)).toBeNull();
    fx = fixture({ "yarn.lock": "" }, null);
    expect(detectCliRunner(fx.root)).toEqual({ packageManager: "yarn", runner: "yarn callsign" });
  });

  it("renders context-first agent snippets with custom runners and namespaces", () => {
    const rendered = renderAgentsSnippet("node .callsign/cli/callsign.js", "BILL");
    expect(rendered).toContain("BILL-8F29C2A1");
    expect(rendered).toContain("node .callsign/cli/callsign.js context <code> --json");
    expect(rendered).toContain("node .callsign/cli/callsign.js inspect <code> --json");
    expect(rendered.indexOf("context <code> --json")).toBeLessThan(rendered.indexOf("inspect <code> --json"));
    expect(rendered).toContain("node .callsign/cli/callsign.js check --json");
    expect(rendered).toContain("never a bare `npx callsign`");
    expect(rendered).not.toContain("npx --no --");
    expect(rendered).not.toContain("APP-8F29C2A1");
  });

  it("writes non-JS .callsign/cli runner into AGENTS.md during setup", async () => {
    fx = fixture({ ".callsign/cli/callsign.js": "// stub\n", "pyproject.toml": '[project]\nname = "orders-svc"\n', "src/a.py": 'def f():\n    raise ValueError("a")\n' }, null);
    const r = await fx.cli("setup", "--ci", "none", "--json");
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ ok: true, namespace: "ORDERSSVC", packageManager: null, runner: "node .callsign/cli/callsign.js" });
    const agents = fx.read("AGENTS.md");
    expect(agents).toContain("ORDERSSVC-8F29C2A1");
    expect(agents).toContain("node .callsign/cli/callsign.js context <code> --json");
    expect(agents).toContain("node .callsign/cli/callsign.js inspect <code> --json");
    expect(agents).not.toContain("npx --no --");
  });

  it("validates and safely double-quotes workingDirectory and version in workflowFor", () => {
    const rootWorkflow = workflowFor("0.6.0", ".");
    expect(rootWorkflow).not.toContain("working-directory:");
    expect(rootWorkflow).not.toContain("actions/setup-node");
    expect(rootWorkflow).toContain("uses: EvanGribar/Callsign@v0.6.0\n");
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

  it("gates generate on unverified runtimes for Java, Kotlin, C#, PHP, and Ruby without modifying source files", async () => {
    const cases = [
      {
        name: "Java",
        manifest: ["pom.xml", "<project></project>\n"],
        file: "src/Main.java",
        source: 'public class Main {\n  static void fail() {\n    throw new IllegalArgumentException("bad");\n  }\n}\n',
        runtimeDir: "runtimes/jvm",
      },
      {
        name: "Kotlin",
        manifest: ["build.gradle.kts", 'plugins { kotlin("jvm") }\n'],
        file: "src/Main.kt",
        source: 'fun fail() {\n  throw IllegalStateException("bad")\n}\n',
        runtimeDir: "runtimes/jvm",
      },
      {
        name: "C#",
        manifest: ["App.csproj", "<Project Sdk=\"Microsoft.NET.Sdk\"></Project>\n"],
        file: "Program.cs",
        source: 'class Program {\n  static void Fail() {\n    throw new System.InvalidOperationException("bad");\n  }\n}\n',
        runtimeDir: "runtimes/dotnet",
      },
      {
        name: "PHP",
        manifest: ["composer.json", '{"name":"acme/app"}\n'],
        file: "src/app.php",
        source: '<?php\nfunction fail() {\n  throw new RuntimeException("bad");\n}\n',
        runtimeDir: "runtimes/php",
      },
      {
        name: "Ruby",
        manifest: ["Gemfile", 'source "https://rubygems.org"\n'],
        file: "lib/app.rb",
        source: 'def fail_now\n  raise ArgumentError, "bad"\nend\n',
        runtimeDir: "runtimes/ruby",
      },
    ] as const;

    for (const c of cases) {
      fx?.cleanup();
      fx = fixture(
        {
          [c.manifest[0]]: c.manifest[1],
          [c.file]: c.source,
          ".github/keep": "",
          ".callsign/cli/callsign.js": "#!/usr/bin/env node\n",
        },
        null,
      );
      const r = await fx.cli("setup", "--json");
      expect(r.code, c.name).toBe(0);
      expect(r.json.ok, c.name).toBe(true);
      expect(r.json.generate, c.name).toBeNull();
      expect(r.json.check, c.name).toBeNull();
      expect(r.json.runner, c.name).toBe("node .callsign/cli/callsign.js");
      expect(r.json.steps.map((s: any) => [s.id, s.status]), c.name).toEqual([
        ["config", "done"],
        ["generate", "skipped"],
        ["ci", "done"],
        ["agents", "done"],
      ]);
      // Zero source files modified.
      expect(fx.read(c.file), c.name).toBe(c.source);
      expect(existsSync(join(fx.root, "callsign.config.json")), c.name).toBe(true);
      expect(existsSync(join(fx.root, ".github/workflows/callsign.yml")), c.name).toBe(true);
      const agents = fx.read("AGENTS.md");
      expect(agents, c.name).toContain("node .callsign/cli/callsign.js inspect");
      expect(agents, c.name).not.toContain('throw new Error("...")');
      expect(agents, c.name).not.toContain("identify(");
      const nextText = r.json.nextSteps.join("\n");
      expect(nextText, c.name).toContain(c.runtimeDir);
      expect(nextText, c.name).toContain("node .callsign/cli/callsign.js generate");
    }
  });

  it("allows overriding the runtime gate with --allow-unverified-runtime", async () => {
    const javaSource = 'public class Main {\n  static void fail() {\n    throw new IllegalArgumentException("bad");\n  }\n}\n';
    fx = fixture({ "pom.xml": "<project></project>\n", "src/Main.java": javaSource, ".github/keep": "" }, null);
    const r = await fx.cli("setup", "--allow-unverified-runtime", "--json");
    expect(r.code).toBe(0);
    expect(r.json.ok).toBe(true);
    expect(r.json.steps.find((s: any) => s.id === "generate")).toMatchObject({ status: "done" });
    expect(fx.read("src/Main.java")).toContain("Callsign.identify(");
    expect((await fx.cli("check", "--json")).code).toBe(0);
  });

  it("skips generate for Python and Go when their runtimes are missing, and runs generate when installed", async () => {
    const pySource = 'def load():\n    raise ValueError("missing")\n';
    fx = fixture({ "pyproject.toml": '[project]\nname = "orders"\n', "app/orders.py": pySource, ".github/keep": "" }, null);
    const pyMissing = await fx.cli("setup", "--json");
    expect(pyMissing.code).toBe(0);
    expect(pyMissing.json.ok).toBe(true);
    expect(pyMissing.json.generate).toBeNull();
    expect(fx.read("app/orders.py")).toBe(pySource);
    expect(pyMissing.json.nextSteps.join("\n")).toContain("callsign_runtime-");

    // Once the Python runtime is added, setup runs generate and check passes.
    fx.write("requirements.txt", "callsign-runtime\n");
    const pyInstalled = await fx.cli("setup", "--json");
    expect(pyInstalled.code).toBe(0);
    expect(pyInstalled.json.ok).toBe(true);
    expect(pyInstalled.json.steps.find((s: any) => s.id === "generate")).toMatchObject({ status: "done" });
    expect(fx.read("app/orders.py")).toContain("identify(ValueError(");
    expect((await fx.cli("check", "--json")).code).toBe(0);

    fx.cleanup();
    const goSource = 'package orders\n\nimport "errors"\n\nfunc Load() error {\n\treturn errors.New("bad")\n}\n';
    fx = fixture({ "go.mod": "module example.com/orders\n\ngo 1.21\n", "orders.go": goSource, ".github/keep": "" }, null);
    const goMissing = await fx.cli("setup", "--json");
    expect(goMissing.code).toBe(0);
    expect(goMissing.json.ok).toBe(true);
    expect(goMissing.json.generate).toBeNull();
    expect(fx.read("orders.go")).toBe(goSource);
    expect(goMissing.json.nextSteps.join("\n")).toContain("go get github.com/EvanGribar/Callsign/runtimes/go/callsign@v");

    fx.write("go.mod", "module example.com/orders\n\ngo 1.21\n\nrequire github.com/EvanGribar/Callsign/runtimes/go/callsign v0.6.0\n");
    const goInstalled = await fx.cli("setup", "--json");
    expect(goInstalled.code).toBe(0);
    expect(goInstalled.json.ok).toBe(true);
    expect(goInstalled.json.steps.find((s: any) => s.id === "generate")).toMatchObject({ status: "done" });
    expect(fx.read("orders.go")).toContain("callsign.Identify(");
    expect((await fx.cli("check", "--json")).code).toBe(0);
  });
});
