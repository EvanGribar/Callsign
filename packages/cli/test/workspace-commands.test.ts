import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixture, type Fixture } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

let fx: Fixture;
afterEach(() => fx?.cleanup());

const config = (namespace: string) => JSON.stringify({ namespace, include: ["src/**/*.ts"] });
const pkg = (name: string) => JSON.stringify({ name });
const throws = (message: string, fn = "f") => `export function ${fn}() {\n  throw new Error("${message}");\n}\n`;

/** A workspace of web (WEB) and api (API); extra projects can share a namespace. */
function workspace(namespaces: Record<string, string> = { web: "WEB", api: "API" }): Fixture {
  const f = fixture({}, null);
  f.write("package.json", JSON.stringify({ name: "root", private: true }));
  f.write("pnpm-workspace.yaml", "packages:\n  - 'apps/*'\n");
  for (const [dir, ns] of Object.entries(namespaces)) {
    f.write(`apps/${dir}/package.json`, pkg(dir));
    f.write(`apps/${dir}/callsign.config.json`, config(ns));
    f.write(`apps/${dir}/src/x.ts`, throws(`${dir} failed`));
  }
  return f;
}

const git = (f: Fixture, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: f.root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

describe("workspace root: commands that need one project", () => {
  it("annotate reports a workspace-root error, while setup orchestrates the workspace", async () => {
    fx = workspace();
    const a = await fx.cli("annotate", "--plan", "--json");
    expect(a.code).toBe(2);
    expect(a.json.error.type).toBe("workspace-root");
    expect(a.json.error.details.join("\n")).toContain("--cwd <package dir> annotate --plan");

    // Setup at a workspace root preserves existing package configs and exits 0.
    const s = await fx.cli("setup", "--ci", "none", "--no-agents", "--json");
    expect(s.code).toBe(0);
    expect(s.json.ok).toBe(true);
    expect(s.json.workspaces.map((w: any) => [w.dir, w.namespace, w.configCreated])).toEqual([
      ["apps/api", "API", false],
      ["apps/web", "WEB", false],
    ]);
  });

  it("exposure runs every project from the workspace root", async () => {
    fx = workspace();
    const r = await fx.cli("exposure", "--json");
    expect(r.code).toBe(0);
    expect(r.json.workspaces.map((w: any) => [w.dir, w.namespace])).toEqual([
      ["apps/api", "API"],
      ["apps/web", "WEB"],
    ]);
    expect(r.json.workspaces[0].summary).toBeDefined();
    const text = await fx.cli("exposure");
    expect(text.out).toContain("── apps/api (API)");
    expect(text.out).toContain("── apps/web (WEB)");
  });
});

describe("setup: reused retired codes", () => {
  it("does not mark generate as done while a retired code is reused", async () => {
    fx = fixture({});
    const withCode = (msg: string, fn = "beta") =>
      `import { identify } from "@callsign/runtime";\nexport function ${fn}() {\n  throw identify(new Error("${msg}"), "APP-00000002");\n}\n`;
    fx.write("src/b.ts", withCode("beta"));
    await fx.cli("generate");
    fx.remove("src/b.ts");
    await fx.cli("generate"); // retires APP-00000002
    fx.write("src/other.ts", withCode("something else entirely", "unrelated"));

    const r = await fx.cli("setup", "--json", "--ci", "none", "--no-agents");
    expect(r.code).toBe(1);
    expect(r.json.steps.find((s: any) => s.id === "generate").status).toBe("failed");
    expect(r.json.generate.reused).toHaveLength(1);
    const text = await fx.cli("setup", "--ci", "none", "--no-agents");
    expect(text.out).toContain("Could not finish generating identifiers");
    expect(text.out).toContain("APP-00000002");
  });
});

describe("workspace diff", () => {
  it("compares the projects that have the release and reports the rest as skipped", async () => {
    fx = workspace();
    await fx.cli("generate");
    // Only web has a manifest for 1.0.0.
    const m = await fx.cli(
      "--cwd",
      `${fx.root}/apps/web`,
      "manifest",
      "--release",
      "1.0.0",
      "--out",
      "callsign-manifest-1.0.0.json",
    );
    expect(m.code).toBe(0);
    fx.write("apps/web/src/y.ts", throws("new one", "g"));
    await fx.cli("generate");

    const r = await fx.cli("diff", "1.0.0", "current", "--json");
    expect(r.code).toBe(0);
    const byDir = Object.fromEntries(r.json.workspaces.map((w: any) => [w.dir, w]));
    expect(byDir["apps/web"].summary.added).toBe(1);
    expect(byDir["apps/api"].skipped).toMatchObject({ type: "diff-source-not-found" });
    expect(byDir["apps/api"].skipped.message).toContain("1.0.0");

    const text = await fx.cli("diff", "1.0.0");
    expect(text.code).toBe(0);
    expect(text.out).toContain("Skipped:");
    const md = await fx.cli("diff", "1.0.0", "--markdown");
    expect(md.out).toContain("### apps/api (API)\n\nSkipped:");
  });

  it("takes a manifest path relative to the workspace root, for the project it belongs to", async () => {
    fx = workspace();
    await fx.cli("generate");
    await fx.cli(
      "--cwd",
      `${fx.root}/apps/web`,
      "manifest",
      "--release",
      "1.0.0",
      "--out",
      "callsign-manifest-1.0.0.json",
    );
    const r = await fx.cli("diff", "apps/web/callsign-manifest-1.0.0.json", "--json");
    expect(r.code).toBe(0);
    const byDir = Object.fromEntries(r.json.workspaces.map((w: any) => [w.dir, w]));
    expect(byDir["apps/web"].from.release).toBe("1.0.0");
    expect(byDir["apps/api"].skipped.message).toContain("namespace WEB");
  });

  it("still fails when no project can be compared", async () => {
    fx = workspace();
    await fx.cli("generate");
    const r = await fx.cli("diff", "9.9.9", "--json");
    expect(r.code).toBe(2);
    expect(r.json.error.type).toBe("diff-source-not-found");
  });

  it("exits with code 2 and names the failing package when a manifest is invalid", async () => {
    fx = workspace();
    await fx.cli("generate");
    await fx.cli(
      "--cwd",
      `${fx.root}/apps/web`,
      "manifest",
      "--release",
      "1.0.0",
      "--out",
      "callsign-manifest-1.0.0.json",
    );
    fx.write("apps/api/callsign-manifest-1.0.0.json", "{ corrupt json");

    const r = await fx.cli("diff", "1.0.0", "current", "--json");
    expect(r.code).toBe(2);
    expect(r.json.error).toMatchObject({ type: "manifest-invalid", workspace: "apps/api" });
    expect(r.json.error.message).toContain("apps/api");

    const text = await fx.cli("diff", "1.0.0", "current");
    expect(text.code).toBe(2);
    expect(text.err).toContain("apps/api");
  });

  it("exits with code 2 and names the failing package when a registry is invalid", async () => {
    fx = workspace();
    await fx.cli("generate");
    git(fx, "init", "-q", "-b", "main");
    fx.write("apps/api/.callsign/errors.json", "{ corrupt");
    git(fx, "add", ".");
    git(fx, "commit", "-qm", "corrupt api registry");
    fx.remove("apps/api/.callsign/errors.json");

    const gitBad = await fx.cli("diff", "HEAD", "current", "--json");
    expect(gitBad.code).toBe(2);
    expect(gitBad.json.error).toMatchObject({ type: "registry-invalid", workspace: "apps/api" });
    expect(gitBad.json.error.message).toContain("apps/api");

    // Corrupt working-tree registry also fails with attribution.
    fx.write("apps/web/.callsign/errors.json", "{ corrupt");
    const curBad = await fx.cli("diff", "current", "current", "--json");
    expect(curBad.code).toBe(2);
    expect(curBad.json.error).toMatchObject({ type: "registry-invalid", workspace: "apps/web" });
    expect(curBad.json.error.message).toContain("apps/web");
  });
});

describe("workspace pre-flight validation and fail-fast attribution", () => {
  it("generate validates all registries before writing any package (corrupt registry)", async () => {
    fx = workspace();
    const apiBefore = fx.read("apps/api/src/x.ts");
    fx.write("apps/web/.callsign/errors.json", "{ corrupt");

    const r = await fx.cli("generate", "--json");
    expect(r.code).toBe(2);
    expect(r.json.error).toMatchObject({ type: "registry-invalid", workspace: "apps/web" });
    expect(r.json.error.message).toContain("apps/web");
    expect(fx.read("apps/api/src/x.ts")).toBe(apiBefore);
    expect(existsSync(join(fx.root, "apps/api/.callsign/errors.json"))).toBe(false);

    const text = await fx.cli("generate");
    expect(text.code).toBe(2);
    expect(text.err).toContain("apps/web");
  });

  it("generate validates all registries before writing any package (namespace mismatch)", async () => {
    fx = workspace();
    const apiBefore = fx.read("apps/api/src/x.ts");
    fx.write("apps/web/.callsign/errors.json", JSON.stringify({ schemaVersion: 1, namespace: "OTHER", errors: {} }));

    const r = await fx.cli("generate", "--json");
    expect(r.code).toBe(2);
    expect(r.json.error).toMatchObject({ type: "registry-invalid", workspace: "apps/web" });
    expect(r.json.error.message).toContain("apps/web");
    expect(fx.read("apps/api/src/x.ts")).toBe(apiBefore);
    expect(existsSync(join(fx.root, "apps/api/.callsign/errors.json"))).toBe(false);
  });

  it("baseline validates all packages before writing any baseline file", async () => {
    fx = workspace();
    fx.write("apps/api/src/x.ts", "export function f(x: any) {\n  throw x.makeError();\n}\n");
    fx.write("apps/web/.callsign/baseline.json", "{ corrupt");

    const r = await fx.cli("baseline", "--json");
    expect(r.code).toBe(2);
    expect(r.json.error).toMatchObject({ type: "baseline-invalid", workspace: "apps/web" });
    expect(r.json.error.message).toContain("apps/web");
    expect(existsSync(join(fx.root, "apps/api/.callsign/baseline.json"))).toBe(false);

    // Parse error in a later package also aborts before writing the first package.
    fx.remove("apps/web/.callsign/baseline.json");
    fx.write("apps/web/src/x.ts", "export function broken( {\n");
    const parseFail = await fx.cli("baseline", "--json");
    expect(parseFail.code).toBe(2);
    expect(parseFail.json.error).toMatchObject({ type: "baseline-invalid", workspace: "apps/web" });
    expect(existsSync(join(fx.root, "apps/api/.callsign/baseline.json"))).toBe(false);
  });

  it("baseline --prune updates existing baselines and never creates empty ones in other packages", async () => {
    fx = workspace();
    fx.write("apps/api/src/x.ts", "export function f(x: any) {\n  throw x.makeError();\n}\n");
    await fx.cli("--cwd", `${fx.root}/apps/api`, "baseline");
    // Fix the ambiguous location in apps/api so the baseline entry becomes stale.
    fx.write("apps/api/src/x.ts", throws("fixed"));

    const r = await fx.cli("baseline", "--prune", "--json");
    expect(r.code).toBe(0);
    const byDir = Object.fromEntries(r.json.workspaces.map((w: any) => [w.dir, w]));
    expect(byDir["apps/api"]).toMatchObject({
      changed: true,
      entries: 0,
      removed: [expect.objectContaining({ file: "src/x.ts" })],
    });
    expect(byDir["apps/web"]).toMatchObject({ changed: false, entries: 0, added: [], removed: [] });
    expect(existsSync(join(fx.root, "apps/web/.callsign/baseline.json"))).toBe(false);
  });

  it("attributes config and list errors to the failing package in --json output", async () => {
    fx = workspace();
    fx.write("apps/web/.callsign/errors.json", "{ corrupt");
    const l = await fx.cli("list", "--json");
    expect(l.code).toBe(2);
    expect(l.json.error).toMatchObject({ type: "registry-invalid", workspace: "apps/web" });

    fx.write("apps/web/callsign.config.json", "{ bad");
    const c = await fx.cli("scan", "--json");
    expect(c.code).toBe(2);
    expect(c.json.error).toMatchObject({ type: "config-invalid", workspace: "apps/web" });
  });
});

describe("inspect and context with a shared namespace", () => {
  it("find the project whose registry has the code", async () => {
    fx = workspace({ web: "SAME", api: "SAME" });
    await fx.cli("generate");
    const registry = (dir: string) => Object.keys(JSON.parse(fx.read(`apps/${dir}/.callsign/errors.json`)).errors);
    const [apiCode] = registry("api");
    const [webCode] = registry("web");
    expect(apiCode).not.toBe(webCode);

    for (const [code, dir] of [
      [webCode, "apps/web"],
      [apiCode, "apps/api"],
    ] as const) {
      const i = await fx.cli("inspect", code!, "--json");
      expect(i.code, code).toBe(0);
      expect(i.json.workspace).toBe(dir);
      const c = await fx.cli("context", code!, "--json");
      expect(c.code, code).toBe(0);
      expect(c.json.workspace).toBe(dir);
    }
  });
});

describe("check at a workspace root prints what a single project prints", () => {
  it("shows the --changed scope, the --base confirmation and the fix tips", async () => {
    fx = workspace();
    await fx.cli("generate");
    git(fx, "init", "-q", "-b", "main");
    git(fx, "add", ".");
    git(fx, "commit", "-qm", "initial");

    const passed = await fx.cli("check", "--base", "HEAD");
    expect(passed.code).toBe(0);
    expect(passed.out).toContain("Registry history compared with HEAD");
    expect(passed.out).toContain("nothing lost or rewritten");

    // An unidentified error in api, and the same code twice in web.
    fx.write("apps/api/src/new.ts", throws("brand new", "n"));
    const changed = await fx.cli("check", "--changed");
    expect(changed.code).toBe(1);
    expect(changed.out).toMatch(/Callsign check failed \(2 projects\) \(\d+ changed files since HEAD/);
    expect(changed.out).toContain("Run `npx --no -- callsign check --fix` here to fix all of these.");

    await fx.cli("generate");
    const code = Object.keys(JSON.parse(fx.read("apps/web/.callsign/errors.json")).errors)[0]!;
    fx.write(
      "apps/web/src/dup.ts",
      `import { identify } from "@callsign/runtime";\nexport function d() {\n  throw identify(new Error("dup"), "${code}");\n}\n`,
    );
    const dup = await fx.cli("check");
    expect(dup.code).toBe(1);
    expect(dup.out).toContain("callsign check --fix --unsafe --dry-run");
  });

  it("prints throw summaries, default-mode ambiguous warnings, and baseline coverage counts on passing runs", async () => {
    fx = workspace();
    fx.write(
      "apps/api/src/x.ts",
      `export function f(x: any) {\n  if (x) throw x.makeError();\n  throw new Error("api");\n}\n`,
    );
    fx.write(
      "apps/web/src/x.ts",
      `export function g(y: any) {\n  if (y) throw y.makeError();\n  throw new Error("web");\n}\n`,
    );
    await fx.cli("generate");

    const defaultPass = await fx.cli("check");
    expect(defaultPass.code).toBe(0);
    expect(defaultPass.out).toContain(
      "4 throw statements scanned: 2 registered, 0 without a code, 2 ambiguous, 0 skipped",
    );
    expect(defaultPass.out).toContain("2 ambiguous locations were not checked");

    // Enable baseline enforcement on apps/web only.
    fx.write(
      "apps/web/callsign.config.json",
      JSON.stringify({ namespace: "WEB", include: ["src/**/*.ts"], enforcement: "baseline" }),
    );
    await fx.cli("--cwd", `${fx.root}/apps/web`, "baseline");

    const baselinePass = await fx.cli("check");
    expect(baselinePass.code).toBe(0);
    expect(baselinePass.out).toContain("1 ambiguous locations were not checked");
    expect(baselinePass.out).toContain(
      "1 ambiguous locations allowed by the baseline (apps/web/.callsign/baseline.json).",
    );
  });

  it("formats registry, baseline, and config paths relative to the workspace root in fix hints", async () => {
    fx = workspace();
    await fx.cli("generate");

    // Corrupt registry in apps/api + baseline-invalid and parse-error in apps/web.
    fx.write("apps/api/.callsign/errors.json", JSON.stringify({ schemaVersion: 1, namespace: "WRONG", errors: {} }));
    fx.write(
      "apps/web/callsign.config.json",
      JSON.stringify({ namespace: "WEB", include: ["src/**/*.ts"], enforcement: "baseline" }),
    );
    fx.write("apps/web/.callsign/baseline.json", "{ invalid");
    fx.write("apps/web/src/bad.ts", "export function broken( {\n");

    const r = await fx.cli("check", "--json");
    expect(r.code).toBe(1);
    const byType = Object.fromEntries(r.json.issues.map((i: any) => [i.type, i]));
    expect(byType["registry-invalid"].fix.instructions).toContain("apps/api/.callsign/errors.json");
    expect(byType["registry-invalid"].fix.instructions).toContain("apps/api/callsign.config.json");
    expect(byType["baseline-invalid"].fix.instructions).toContain("apps/web/.callsign/baseline.json");
    expect(byType["parse-error"].fix.instructions).toContain("apps/web/callsign.config.json");

    const text = await fx.cli("check");
    expect(text.out).toContain("apps/api/.callsign/errors.json");
    expect(text.out).toContain("apps/api/callsign.config.json");
    expect(text.out).toContain("apps/web/.callsign/baseline.json");
  });
});
