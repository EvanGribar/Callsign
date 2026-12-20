import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderAgentsSnippet } from "../src/agents-snippet.js";
import { checkCi, readPackageJson } from "../src/doctor.js";
import { detectCliRunner, suggestNamespace, workflowFor } from "../src/setup.js";
import { fixture, type Fixture } from "./helpers.js";

let fx: Fixture;
afterEach(() => fx?.cleanup());

const SRC = `export function a() {\n  throw new Error("a");\n}\n`;

describe("callsign setup", () => {
  it("goes from a bare project to a passing check in one command", async () => {
    fx = fixture(
      {
        "package.json": JSON.stringify({ name: "@acme/billing-api" }),
        "pnpm-lock.yaml": "",
        "src/a.ts": SRC,
        ".github/keep": "",
      },
      null,
    );
    const r = await fx.cli("setup", "--json");
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ ok: true, namespace: "BILLINGAPI", packageManager: "pnpm" });
    expect(r.json.steps.map((s: any) => [s.id, s.status])).toEqual([
      ["config", "done"],
      ["generate", "done"],
      ["ci", "done"],
      ["agents", "done"],
    ]);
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
    expect(
      (await fx.cli("doctor", "--json")).json.checks.filter(
        (c: any) => c.status === "warn" && ["ci", "agents"].includes(c.id),
      ),
    ).toEqual([]);
  });

  it("is safe to run again and changes nothing", async () => {
    fx = fixture({ "package.json": "{}", "src/a.ts": SRC, ".github/keep": "" }, null);
    await fx.cli("setup", "--json");
    const before = [
      fx.read("src/a.ts"),
      fx.read("AGENTS.md"),
      fx.read(".callsign/errors.json"),
      fx.read(".github/workflows/callsign.yml"),
    ];
    const again = (await fx.cli("setup", "--json")).json;
    expect(again.ok).toBe(true);
    expect(again.steps.every((s: any) => s.status === "skipped")).toBe(true);
    expect([
      fx.read("src/a.ts"),
      fx.read("AGENTS.md"),
      fx.read(".callsign/errors.json"),
      fx.read(".github/workflows/callsign.yml"),
    ]).toEqual(before);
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
      {
        "package.json": JSON.stringify({ dependencies: { express: "^5" } }),
        "src/a.ts": `export function f(C: new (m: string) => Error) {\n  throw new C("x");\n}\n`,
      },
      null,
    );
    const r = (await fx.cli("setup", "--json")).json;
    expect(r.ok).toBe(true);
    expect(r.init.advice.recommended).toBe("strict");
    expect(r.nextSteps.join("\n")).toContain("@callsign/runtime/express");
    expect((await fx.cli("setup")).out).toContain("What is left");
  });

  it("asks for one setup per package at a workspace root", async () => {
    fx = fixture(
      {
        "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
        "packages/api/package.json": JSON.stringify({ name: "@acme/api" }),
        "packages/api/src/a.ts": SRC,
      },
      null,
    );
    const r = await fx.cli("setup", "--json");
    expect(r.code).toBe(2);
    expect(r.json.error.details[0]).toBe("npx --no -- callsign --cwd packages/api setup --namespace API");
    expect((await fx.cli("--cwd", join(fx.root, "packages/api"), "setup", "--json")).code).toBe(0);
  });

  it("prints detected local runner commands in setup text output and workspace-root errors", async () => {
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
    const wsErr = await fx.cli("setup", "--json");
    expect(wsErr.code).toBe(2);
    expect(wsErr.json.error.details[0]).toBe("pnpm exec callsign --cwd packages/api setup --namespace API");

    const text = await fx.cli("--cwd", join(fx.root, "packages/api"), "setup");
    expect(text.code).toBe(0);
    expect(text.out).toContain("Run `pnpm exec callsign doctor` for the full list.");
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
    fx = fixture(
      {
        ".callsign/cli/callsign.js": "// stub\n",
        "pyproject.toml": '[project]\nname = "orders-svc"\n',
        "src/a.py": 'def f():\n    raise ValueError("a")\n',
      },
      null,
    );
    const r = await fx.cli("setup", "--ci", "none", "--json");
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({
      ok: true,
      namespace: "ORDERSSVC",
      packageManager: null,
      runner: "node .callsign/cli/callsign.js",
    });
    const agents = fx.read("AGENTS.md");
    expect(agents).toContain("ORDERSSVC-8F29C2A1");
    expect(agents).toContain("node .callsign/cli/callsign.js context <code> --json");
    expect(agents).toContain("node .callsign/cli/callsign.js inspect <code> --json");
    expect(agents).not.toContain("npx --no --");
  });

  it("validates and safely double-quotes workingDirectory and version in workflowFor", () => {
    expect(workflowFor("0.6.0", ".")).not.toContain("working-directory:");
    expect(workflowFor("0.6.0", "packages/api")).toContain('working-directory: "packages/api"\n');
    expect(workflowFor("0.6.0", 'packages/a : b #1 "quoted"')).toContain(
      'working-directory: "packages/a : b #1 \\"quoted\\""\n',
    );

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

  it.skipIf(process.platform === "win32")(
    "rejects a newline-bearing subdirectory name without writing a workflow",
    async () => {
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
    },
  );

  it("reuses scan snapshots across setup stages (2 scans when editing files, 1 scan when clean)", async () => {
    fx = fixture(
      { "package.json": JSON.stringify({ name: "@acme/billing-api" }), "src/a.ts": SRC, ".github/keep": "" },
      null,
    );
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
        manifest: ["App.csproj", '<Project Sdk="Microsoft.NET.Sdk"></Project>\n'],
        file: "Program.cs",
        source:
          'class Program {\n  static void Fail() {\n    throw new System.InvalidOperationException("bad");\n  }\n}\n',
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
      expect(
        r.json.steps.map((s: any) => [s.id, s.status]),
        c.name,
      ).toEqual([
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
    const javaSource =
      'public class Main {\n  static void fail() {\n    throw new IllegalArgumentException("bad");\n  }\n}\n';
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
    fx = fixture(
      { "pyproject.toml": '[project]\nname = "orders"\n', "app/orders.py": pySource, ".github/keep": "" },
      null,
    );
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
    fx = fixture(
      { "go.mod": "module example.com/orders\n\ngo 1.21\n", "orders.go": goSource, ".github/keep": "" },
      null,
    );
    const goMissing = await fx.cli("setup", "--json");
    expect(goMissing.code).toBe(0);
    expect(goMissing.json.ok).toBe(true);
    expect(goMissing.json.generate).toBeNull();
    expect(fx.read("orders.go")).toBe(goSource);
    expect(goMissing.json.nextSteps.join("\n")).toContain(
      "go get github.com/EvanGribar/Callsign/runtimes/go/callsign@v",
    );

    fx.write(
      "go.mod",
      "module example.com/orders\n\ngo 1.21\n\nrequire github.com/EvanGribar/Callsign/runtimes/go/callsign v0.6.0\n",
    );
    const goInstalled = await fx.cli("setup", "--json");
    expect(goInstalled.code).toBe(0);
    expect(goInstalled.json.ok).toBe(true);
    expect(goInstalled.json.steps.find((s: any) => s.id === "generate")).toMatchObject({ status: "done" });
    expect(fx.read("orders.go")).toContain("callsign.Identify(");
    expect((await fx.cli("check", "--json")).code).toBe(0);
  });
});
