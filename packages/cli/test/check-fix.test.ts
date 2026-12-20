import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VERSION } from "../src/cli.js";
import { PROVISIONAL_NOTICE } from "../src/generate.js";
import { fixture, type Fixture } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

let fx: Fixture;
afterEach(() => fx?.cleanup());

const RUNTIME = `import { identify } from "@callsign/runtime";\n`;
const REGISTRY = ".callsign/errors.json";
const BASELINE = ".callsign/baseline.json";

const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: fx.root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

const commit = (msg: string) => {
  git("add", "-A");
  git("commit", "-qm", msg);
};

describe("callsign check --fix", () => {
  it("stays strictly read-only without --fix and preserves exit codes 0, 1, and 2", async () => {
    const src = `export function a() {\n  throw new Error("a");\n}\n`;
    fx = fixture({ "src/a.ts": src });

    const fail = await fx.cli("check", "--json");
    expect(fail.code).toBe(1);
    expect(fail.json.ok).toBe(false);
    expect(fail.json.appliedFixes).toBeUndefined();
    expect(fx.read("src/a.ts")).toBe(src);
    expect(existsSync(join(fx.root, REGISTRY))).toBe(false);

    const textFail = await fx.cli("check");
    expect(textFail.code).toBe(1);
    expect(textFail.out).toContain("Run `callsign check --fix` to fix all of these.");

    await fx.cli("generate");
    const pass = await fx.cli("check", "--json");
    expect(pass.code).toBe(0);
    expect(pass.json.ok).toBe(true);

    const bad = await fx.cli("check", "--strict", "--baseline", "--json");
    expect(bad.code).toBe(2);
  });

  it("rejects invalid flag combinations with exit code 2", async () => {
    fx = fixture({ "src/a.ts": `export function a() {\n  throw new Error("a");\n}\n` });

    const unsafeOnly = await fx.cli("check", "--unsafe", "--json");
    expect(unsafeOnly.code).toBe(2);
    expect(unsafeOnly.json.error.type).toBe("config-invalid");
    expect(unsafeOnly.json.error.message).toContain("--unsafe needs --fix");

    const dryRunOnly = await fx.cli("check", "--dry-run", "--json");
    expect(dryRunOnly.code).toBe(2);
    expect(dryRunOnly.json.error.type).toBe("config-invalid");
    expect(dryRunOnly.json.error.message).toContain("--dry-run needs --fix");

    const changedAndFix = await fx.cli("check", "--fix", "--changed", "--json");
    expect(changedAndFix.code).toBe(2);
    expect(changedAndFix.json.error.type).toBe("config-invalid");
    expect(changedAndFix.json.error.message).toContain("--fix cannot be used with --changed");
  });

  it("resolves mixed missing identifiers and stale baseline entries in one pass and sets autoFixable=true", async () => {
    fx = fixture(
      {
        "src/a.ts": `export function a(x: any) {\n  throw x.make();\n}\n`,
        "src/b.ts": `export function b() {\n  throw new Error("b");\n}\n`,
      },
      { namespace: "APP", include: ["src/**/*.ts"], enforcement: "baseline" },
    );
    await fx.cli("generate");
    await fx.cli("baseline");

    // Make baseline stale (remove ambiguous throw) and add a missing identifier.
    fx.write("src/a.ts", `export function a() {\n  return 1;\n}\n`);
    fx.write("src/c.ts", `export function c() {\n  throw new Error("c");\n}\n`);

    const before = await fx.cli("check", "--json");
    expect(before.code).toBe(1);
    expect(before.json.autoFixable).toBe(true);
    expect(before.json.issues.map((i: any) => i.type).sort()).toEqual(["baseline-stale", "missing-identifier"]);

    const fixed = await fx.cli("check", "--fix", "--json");
    expect(fixed.code).toBe(0);
    expect(fixed.json.ok).toBe(true);
    expect(fixed.json.issues).toEqual([]);
    expect(fixed.json.appliedFixes.map((f: any) => f.action)).toEqual(["generate", "prune-baseline"]);
    expect(JSON.parse(fx.read(BASELINE)).entries).toEqual([]);
    expect(fx.read("src/c.ts")).toMatch(/identify\(new Error\("c"\), "APP-[0-9A-F]{8}"\)/);
  });

  it("supports --write as an alias for --fix", async () => {
    fx = fixture({ "src/a.ts": `export function a() {\n  throw new Error("a");\n}\n` });
    const r = await fx.cli("check", "--write");
    expect(r.code).toBe(0);
    expect(r.out).toContain("Fixed:");
    expect(r.out).toContain("Callsign check passed");
    expect(fx.read("src/a.ts")).toMatch(/identify\(new Error\("a"\), "APP-[0-9A-F]{8}"\)/);
  });

  it("runs recover -> generate -> prune-baseline in deterministic order with --base", async () => {
    fx = fixture(
      {
        "src/a.ts": `export function a(x: any) {\n  throw x.make();\n}\n`,
        "src/b.ts": `export function b() {\n  throw new Error("b");\n}\n`,
        "src/old.ts": `export function old() {\n  throw new Error("old");\n}\n`,
      },
      { namespace: "APP", include: ["src/**/*.ts"], enforcement: "baseline" },
    );
    await fx.cli("generate");
    await fx.cli("baseline");
    git("init", "-q", "-b", "main");
    commit("base");

    // Retire old.ts, then tamper with registry by deleting the retired code, make baseline stale, and add a new error.
    fx.remove("src/old.ts");
    await fx.cli("generate");
    const reg = JSON.parse(fx.read(REGISTRY));
    const retiredCode = Object.entries(reg.errors).find(([, e]: any) => e.status === "retired")![0];
    delete reg.errors[retiredCode];
    fx.write(REGISTRY, JSON.stringify(reg, null, 2));

    fx.write("src/a.ts", `export function a() {\n  return 1;\n}\n`);
    fx.write("src/c.ts", `export function c() {\n  throw new Error("c");\n}\n`);

    const before = await fx.cli("check", "--base", "main", "--json");
    expect(before.code).toBe(1);
    expect(before.json.autoFixable).toBe(true);

    const fixed = await fx.cli("check", "--fix", "--base", "main", "--json");
    expect(fixed.code).toBe(0);
    expect(fixed.json.ok).toBe(true);
    expect(fixed.json.appliedFixes.map((f: any) => f.action)).toEqual([
      "restore-registry-history",
      "generate",
      "prune-baseline",
    ]);
    expect(JSON.parse(fx.read(REGISTRY)).errors[retiredCode]).toMatchObject({ status: "retired" });
  });

  it("resolves fixable duplicates and reused retired codes with --fix --unsafe alongside safe issues", async () => {
    fx = fixture({
      "src/a.ts": `export function a() {\n  throw new Error("a");\n}\n`,
      "src/retired.ts": `export function retiredFn() {\n  throw new Error("retired");\n}\n`,
    });
    await fx.cli("generate");
    const reg1 = JSON.parse(fx.read(REGISTRY));
    const codeA = Object.entries(reg1.errors).find(([, e]: any) => e.file === "src/a.ts")![0];
    const codeRetired = Object.entries(reg1.errors).find(([, e]: any) => e.file === "src/retired.ts")![0];

    // Retire codeRetired.
    fx.remove("src/retired.ts");
    await fx.cli("generate");

    // Introduce: duplicate copy of codeA, reused codeRetired on unrelated error, and a missing identifier.
    fx.write("src/dup.ts", `${RUNTIME}export function dup() {\n  throw identify(new Error("dup"), "${codeA}");\n}\n`);
    fx.write(
      "src/reused.ts",
      `${RUNTIME}export function reused() {\n  throw identify(new Error("reused"), "${codeRetired}");\n}\n`,
    );
    fx.write("src/fresh.ts", `export function fresh() {\n  throw new Error("fresh");\n}\n`);

    // Check text recommends --unsafe --dry-run.
    const checkText = await fx.cli("check");
    expect(checkText.code).toBe(1);
    expect(checkText.out).toContain("callsign check --fix --unsafe --dry-run");

    // Preview with --dry-run writes nothing and shows PROVISIONAL_NOTICE.
    const dupBefore = fx.read("src/dup.ts");
    const reusedBefore = fx.read("src/reused.ts");
    const freshBefore = fx.read("src/fresh.ts");
    const regBefore = fx.read(REGISTRY);

    const preview = await fx.cli("check", "--fix", "--unsafe", "--dry-run");
    expect(preview.code).toBe(1);
    expect(preview.out).toContain("Dry run: no files were changed.");
    expect(preview.out).toContain(PROVISIONAL_NOTICE);
    expect(fx.read("src/dup.ts")).toBe(dupBefore);
    expect(fx.read("src/reused.ts")).toBe(reusedBefore);
    expect(fx.read("src/fresh.ts")).toBe(freshBefore);
    expect(fx.read(REGISTRY)).toBe(regBefore);

    // Apply with --fix --unsafe resolves everything in one pass and exits 0.
    const fixed = await fx.cli("check", "--fix", "--unsafe", "--json");
    expect(fixed.code).toBe(0);
    expect(fixed.json.ok).toBe(true);
    expect(fixed.json.issues).toEqual([]);
    expect(fixed.json.appliedFixes).toHaveLength(1);
    expect(fixed.json.appliedFixes[0].action).toBe("generate");
    expect(fixed.json.appliedFixes[0].summary).toContain("duplicate copy recoded");
    expect(fixed.json.appliedFixes[0].summary).toContain("reused retired code recoded");
  });

  it("reports planned safe fixes and provisional codes with --fix --dry-run without modifying files", async () => {
    fx = fixture(
      {
        "src/a.ts": `export function a(x: any) {\n  throw x.make();\n}\n`,
      },
      { namespace: "APP", include: ["src/**/*.ts"], enforcement: "baseline" },
    );
    await fx.cli("generate");
    await fx.cli("baseline");

    fx.write("src/a.ts", `export function a() {\n  throw new Error("new");\n}\n`);
    const srcBefore = fx.read("src/a.ts");
    const baselineBefore = fx.read(BASELINE);
    const regBefore = fx.read(REGISTRY);

    const dryJson = await fx.cli("check", "--fix", "--dry-run", "--json");
    expect(dryJson.code).toBe(1);
    expect(dryJson.json.dryRun).toBe(true);
    expect(dryJson.json.provisional).toBe(true);
    expect(dryJson.json.provisionalNotice).toBe(PROVISIONAL_NOTICE);
    expect(dryJson.json.appliedFixes.map((f: any) => f.action)).toEqual(["generate", "prune-baseline"]);
    expect(fx.read("src/a.ts")).toBe(srcBefore);
    expect(fx.read(BASELINE)).toBe(baselineBefore);
    expect(fx.read(REGISTRY)).toBe(regBefore);

    const dryText = await fx.cli("check", "--fix", "--dry-run");
    expect(dryText.code).toBe(1);
    expect(dryText.out).toContain("Dry run: no files were changed.");
    expect(dryText.out).toContain(PROVISIONAL_NOTICE);
    expect(dryText.out).toContain("(provisional)");
  });

  it("exits 1 when manual issues remain after applying safe fixes", async () => {
    fx = fixture(
      {
        "src/a.ts": `export function a() {\n  throw new Error("a");\n}\n`,
        "src/b.ts": `export function b(x: any) {\n  throw x.make();\n}\n`,
      },
      { namespace: "APP", include: ["src/**/*.ts"], enforcement: "strict" },
    );
    const r = await fx.cli("check", "--fix", "--json");
    expect(r.code).toBe(1);
    expect(r.json.ok).toBe(false);
    expect(r.json.appliedFixes.map((f: any) => f.action)).toEqual(["generate"]);
    expect(r.json.issues.map((i: any) => i.type)).toEqual(["unresolved-error"]);
    expect(fx.read("src/a.ts")).toMatch(/identify\(new Error\("a"\), "APP-[0-9A-F]{8}"\)/);
  });
});

describe("callsign doctor --fix with mixed check issues", () => {
  it("applies both generate and prune-baseline in one pass", async () => {
    fx = fixture(
      {
        "src/a.ts": `export function a(x: any) {\n  throw x.make();\n}\n`,
      },
      { namespace: "APP", include: ["src/**/*.ts"], enforcement: "baseline" },
    );
    fx.write(
      "package.json",
      JSON.stringify({
        name: "app",
        dependencies: { "@callsign/runtime": "x" },
        devDependencies: { "@callsign/cli": "x" },
      }),
    );
    fx.write("node_modules/@callsign/cli/package.json", JSON.stringify({ version: VERSION }));
    fx.write("node_modules/@callsign/runtime/package.json", JSON.stringify({ version: VERSION }));

    await fx.cli("generate");
    await fx.cli("baseline");

    // Create both a stale baseline entry and a missing identifier.
    fx.write("src/a.ts", `export function a() {\n  throw new Error("fixed");\n}\n`);

    const before = await fx.cli("doctor", "--json");
    const beforeCheck = before.json.checks.find((c: any) => c.id === "check");
    expect(beforeCheck.status).toBe("fail");
    expect(beforeCheck.fix).toMatchObject({
      action: "fix-check-issues",
      command: "npx --no -- callsign check --fix --json",
      autoFixable: true,
    });

    const fixed = await fx.cli("doctor", "--fix", "--json");
    expect(fixed.code).toBe(0);
    expect(fixed.json.fixed.map((f: any) => f.action)).toEqual(["generate", "prune-baseline"]);
    expect(fixed.json.checks.find((c: any) => c.id === "check").status).toBe("pass");
    expect(JSON.parse(fx.read(BASELINE)).entries).toEqual([]);
  });
});

describe("workspace check --fix and doctor --fix", () => {
  function setupWorkspace(): Fixture {
    const f = fixture({}, null);
    f.write("package.json", JSON.stringify({ name: "root", private: true }));
    f.write("pnpm-workspace.yaml", "packages:\n  - 'apps/*'\n");
    f.write(
      "apps/api/package.json",
      JSON.stringify({
        name: "api",
        dependencies: { "@callsign/runtime": "x" },
        devDependencies: { "@callsign/cli": "x" },
      }),
    );
    f.write("apps/api/node_modules/@callsign/cli/package.json", JSON.stringify({ version: VERSION }));
    f.write("apps/api/node_modules/@callsign/runtime/package.json", JSON.stringify({ version: VERSION }));
    f.write(
      "apps/api/callsign.config.json",
      JSON.stringify({ namespace: "API", include: ["src/**/*.ts"], enforcement: "baseline" }),
    );
    f.write("apps/api/src/a.ts", `export function a(x: any) {\n  throw x.make();\n}\n`);

    f.write(
      "apps/web/package.json",
      JSON.stringify({
        name: "web",
        dependencies: { "@callsign/runtime": "x" },
        devDependencies: { "@callsign/cli": "x" },
      }),
    );
    f.write("apps/web/node_modules/@callsign/cli/package.json", JSON.stringify({ version: VERSION }));
    f.write("apps/web/node_modules/@callsign/runtime/package.json", JSON.stringify({ version: VERSION }));
    f.write("apps/web/callsign.config.json", JSON.stringify({ namespace: "WEB", include: ["src/**/*.ts"] }));
    f.write("apps/web/src/b.ts", `export function b() {\n  throw new Error("web");\n}\n`);
    return f;
  }

  it("applies check --fix across all workspace projects in deterministic order", async () => {
    fx = setupWorkspace();
    await fx.cli("generate");
    await fx.cli("baseline");

    // Make api have mixed generate + stale baseline, and web have missing identifier.
    fx.write("apps/api/src/a.ts", `export function a() {\n  throw new Error("api-fixed");\n}\n`);
    fx.write("apps/web/src/c.ts", `export function c() {\n  throw new Error("web-new");\n}\n`);

    const dry = await fx.cli("check", "--fix", "--dry-run", "--json");
    expect(dry.code).toBe(1);
    expect(dry.json.dryRun).toBe(true);
    expect(dry.json.provisional).toBe(true);
    expect(dry.json.provisionalNotice).toBe(PROVISIONAL_NOTICE);
    expect(dry.json.appliedFixes.map((f: any) => [f.workspace, f.action])).toEqual([
      ["apps/api", "generate"],
      ["apps/api", "prune-baseline"],
      ["apps/web", "generate"],
    ]);

    const r = await fx.cli("check", "--fix", "--json");
    expect(r.code).toBe(0);
    expect(r.json.ok).toBe(true);
    expect(r.json.appliedFixes.map((f: any) => [f.workspace, f.action])).toEqual([
      ["apps/api", "generate"],
      ["apps/api", "prune-baseline"],
      ["apps/web", "generate"],
    ]);
  });

  it("applies doctor --fix across all workspace projects with mixed check issues", async () => {
    fx = setupWorkspace();
    await fx.cli("generate");
    await fx.cli("baseline");

    fx.write("apps/api/src/a.ts", `export function a() {\n  throw new Error("api-fixed");\n}\n`);
    fx.write("apps/web/src/c.ts", `export function c() {\n  throw new Error("web-new");\n}\n`);

    const r = await fx.cli("doctor", "--fix", "--json");
    expect(r.code).toBe(0);
    expect(r.json.ok).toBe(true);
    const api = r.json.workspaces.find((w: any) => w.dir === "apps/api");
    const web = r.json.workspaces.find((w: any) => w.dir === "apps/web");
    expect(api.fixed.map((f: any) => f.action)).toEqual(["generate", "prune-baseline"]);
    expect(web.fixed.map((f: any) => f.action)).toEqual(["generate"]);
  });
});

describe("fatal CLI errors in guard()", () => {
  const pinnedDocs = (page: string) => `https://github.com/EvanGribar/Callsign/blob/v${VERSION}/docs/${page}`;

  it("attaches recovery hint and pinned docs URL for ConfigError in text and JSON output", async () => {
    fx = fixture({}, { namespace: "lowercase-invalid" });

    const json = await fx.cli("check", "--json");
    expect(json.code).toBe(2);
    expect(json.json.error).toMatchObject({
      type: "config-invalid",
      hint: expect.stringContaining("callsign doctor"),
      docs: pinnedDocs("configuration.md"),
    });

    const text = await fx.cli("check");
    expect(text.code).toBe(2);
    expect(text.err).toContain("Hint:");
    expect(text.err).toContain("callsign doctor");
    expect(text.err).toContain(`Docs: ${pinnedDocs("configuration.md")}`);
  });

  it("attaches recovery hint and pinned docs URL for RegistryError in text and JSON output", async () => {
    fx = fixture({ "src/a.ts": `export function a() {\n  throw new Error("a");\n}\n` });
    fx.write(REGISTRY, "{ not json");

    const json = await fx.cli("generate", "--json");
    expect(json.code).toBe(2);
    expect(json.json.error).toMatchObject({
      type: "registry-invalid",
      hint: expect.stringContaining("callsign recover"),
      docs: pinnedDocs("cli.md"),
    });

    const text = await fx.cli("generate");
    expect(text.code).toBe(2);
    expect(text.err).toContain("Hint:");
    expect(text.err).toContain("callsign recover");
    expect(text.err).toContain(`Docs: ${pinnedDocs("cli.md")}`);
  });

  it("attaches recovery hint and pinned docs URL for BaselineError in text and JSON output", async () => {
    fx = fixture({ "src/a.ts": `export function a() {\n  throw new Error("a");\n}\n` });
    fx.write(BASELINE, "{ not json");

    const json = await fx.cli("baseline", "--json");
    expect(json.code).toBe(2);
    expect(json.json.error).toMatchObject({
      type: "baseline-invalid",
      hint: expect.stringContaining("callsign baseline"),
      docs: pinnedDocs("cli.md"),
    });

    const text = await fx.cli("baseline");
    expect(text.code).toBe(2);
    expect(text.err).toContain("Hint:");
    expect(text.err).toContain("callsign baseline");
    expect(text.err).toContain(`Docs: ${pinnedDocs("cli.md")}`);
  });
});
