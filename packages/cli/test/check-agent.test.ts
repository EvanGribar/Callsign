import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { fixture, type Fixture } from "./helpers.js";

let fx: Fixture;
afterEach(() => fx?.cleanup());

const RUNTIME = `import { identify } from "@callsign/runtime";\n`;

function git(...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    {
      cwd: fx.root,
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).toString();
}

function commitAll(message: string): void {
  git("add", "-A");
  git("commit", "-q", "-m", message);
}

function gitRepo(files: Record<string, string>): void {
  fx = fixture(files);
  git("init", "-q", "-b", "main");
  commitAll("base");
}

describe("check fix hints", () => {
  it("gives every issue type a machine-readable fix", async () => {
    fx = fixture({
      "src/a.ts": `${RUNTIME}export function a() {\n  throw identify(new Error("a"), "APP-11111111");\n}\nexport function b() {\n  throw identify(new Error("b"), "APP-11111111");\n}\nthrow identify(new Error("c"), "OTHER-1");\n`,
      "src/broken.ts": "export const = ;\n",
    });
    fx.write(".callsign/errors.json", "{ nope");
    const r = await fx.cli("check", "--json");
    expect(r.code).toBe(1);
    expect(r.json.autoFixable).toBe(false);
    const byType = Object.fromEntries(r.json.issues.map((i: any) => [i.type, i.fix]));
    expect(byType["duplicate-identifier"]).toMatchObject({ action: "remove-duplicate-identifier", autoFixable: false });
    expect(byType["invalid-identifier"]).toMatchObject({ action: "replace-invalid-identifier", autoFixable: false });
    expect(byType["parse-error"]).toMatchObject({ action: "fix-syntax-or-exclude", command: null, autoFixable: false });
    expect(byType["registry-invalid"]).toMatchObject({ action: "restore-registry", command: null, autoFixable: false });
    expect(byType["registry-invalid"].instructions).toContain("git checkout -- .callsign/errors.json");
    for (const i of r.json.issues) expect(typeof i.fix.instructions).toBe("string");
  });

  it("distinguishes a namespace mismatch and marks generate-only problems as auto-fixable", async () => {
    fx = fixture({ "src/a.ts": `export function a() {\n  throw new Error("a");\n}\n` });
    await fx.cli("generate");
    fx.write("src/b.ts", `throw new Error("b");\n`);
    let r = await fx.cli("check", "--json");
    expect(r.json.autoFixable).toBe(true);
    expect(r.json.issues.map((i: any) => i.fix.action)).toEqual(["generate"]);

    fx.write(".callsign/errors.json", fx.read(".callsign/errors.json").replace('"APP"', '"SHOP"'));
    r = await fx.cli("check", "--json");
    const ns = r.json.issues.find((i: any) => i.type === "registry-invalid");
    expect(ns.fix.action).toBe("fix-registry-namespace");
    expect(r.json.issues.some((i: any) => i.type === "registry-out-of-date")).toBe(false);
  });

  it("returns early on namespace mismatch without noisy registry-out-of-date errors", async () => {
    fx = fixture({ "src/a.ts": `export function a() {\n  throw new Error("a");\n}\n` });
    await fx.cli("generate");
    fx.remove("src/a.ts");
    const reg = JSON.parse(fx.read(".callsign/errors.json"));
    reg.namespace = "OTHER";
    fx.write(".callsign/errors.json", JSON.stringify(reg, null, 2));

    const r = await fx.cli("check", "--json");
    expect(r.code).toBe(1);
    expect(r.json.issues.filter((i: any) => i.type === "registry-invalid")).toHaveLength(1);
    expect(r.json.issues.filter((i: any) => i.type === "registry-out-of-date")).toEqual([]);
  });

  it("is not auto-fixable when the check passes", async () => {
    fx = fixture({ "src/a.ts": "export const a = 1;\n" });
    const r = await fx.cli("check", "--json");
    expect(r.json).toMatchObject({ ok: true, autoFixable: false, issues: [] });
  });

  it("points registry-out-of-date issues at the source, or at the last registered file for retired codes", async () => {
    fx = fixture({
      "src/a.ts": `export function a() {\n  throw new Error("a");\n}\n`,
      "src/b.ts": `export function b() {\n  throw new Error("b");\n}\n`,
    });
    await fx.cli("generate");
    fx.remove("src/b.ts");
    fx.write("src/a.ts", "\n" + fx.read("src/a.ts").replace(`"a"`, `"a2"`));
    const r = await fx.cli("check", "--json");
    const files = r.json.issues.map((i: any) => [i.file, i.line ?? null, i.message.split(" ").slice(1).join(" ")]);
    expect(files).toEqual(
      expect.arrayContaining([
        ["src/a.ts", 5, "has changed (message)"],
        ["src/b.ts", null, "is registered as active but no longer in source"],
      ]),
    );
  });
});

describe("check --changed", () => {
  const OLD = `export function old() {\n  throw new Error("old debt");\n}\n`;

  it("reports only issues in files changed since HEAD, including untracked files", async () => {
    gitRepo({ "src/old.ts": OLD });
    fx.write("src/new.ts", `export function fresh() {\n  throw new Error("new");\n}\n`);

    const r = await fx.cli("check", "--changed", "--json");
    expect(r.code).toBe(1);
    expect(r.json.scope).toEqual({ mode: "changed", base: "HEAD", changedFiles: ["src/new.ts"], hiddenIssues: 1 });
    expect(r.json.issues.map((i: any) => i.file)).toEqual(["src/new.ts"]);

    const full = await fx.cli("check", "--json");
    expect(full.json.issues).toHaveLength(2);

    const human = await fx.cli("check", "--changed");
    expect(human.out).toContain("1 changed files since HEAD; 1 issues in unchanged files not shown");
  });

  it("passes when the changed files are clean, even with debt elsewhere", async () => {
    gitRepo({ "src/old.ts": OLD, "src/ok.ts": "export const x = 1;\n" });
    fx.write("src/ok.ts", "export const x = 2;\n");
    const r = await fx.cli("check", "--changed", "--json");
    expect(r.code).toBe(0);
    expect(r.json.ok).toBe(true);
    expect(r.json.scope.hiddenIssues).toBe(1);
  });

  it("compares against the merge base of a branch and includes committed and deleted files", async () => {
    gitRepo({ "src/old.ts": OLD, "src/gone.ts": `export function gone() {\n  throw new Error("gone");\n}\n` });
    await fx.cli("generate");
    // Re-add the debt the generate above fixed, so main has a known unrelated issue.
    fx.write("src/old.ts", OLD.replace("old debt", "old debt 2").replace("old()", "old2()") + OLD);
    commitAll("main with debt");
    git("checkout", "-q", "-b", "feature");
    fx.remove("src/gone.ts");
    commitAll("delete gone");
    fx.write("src/feature.ts", `export function f() {\n  throw new Error("feature");\n}\n`);
    commitAll("feature");

    const r = await fx.cli("check", "--changed", "main", "--json");
    expect(r.json.scope).toMatchObject({
      mode: "changed",
      base: "main",
      changedFiles: ["src/feature.ts", "src/gone.ts"],
    });
    expect(r.json.issues.map((i: any) => [i.type, i.file]).sort()).toEqual([
      ["missing-identifier", "src/feature.ts"],
      ["registry-out-of-date", "src/gone.ts"],
    ]);
  });

  it("reports every registry issue when the registry itself changed", async () => {
    gitRepo({ "src/a.ts": `export function a() {\n  throw new Error("a");\n}\n` });
    await fx.cli("generate");
    commitAll("codes");
    fx.write(".callsign/errors.json", fx.read(".callsign/errors.json").replace(`"a"`, `"edited"`));
    const r = await fx.cli("check", "--changed", "--json");
    expect(r.json.issues.map((i: any) => [i.type, i.file])).toEqual([["registry-out-of-date", "src/a.ts"]]);
  });

  it("falls back to a full check when the config changed", async () => {
    gitRepo({ "src/old.ts": OLD });
    fx.write("callsign.config.json", JSON.stringify({ namespace: "APP", include: ["src/**/*.ts"] }));
    const r = await fx.cli("check", "--changed", "--json");
    expect(r.json.scope).toEqual({ mode: "full", base: "HEAD", fallbackReason: "callsign.config.json changed" });
    expect(r.json.issues).toHaveLength(1);
  });

  it("falls back to a full check when the baseline file changed", async () => {
    gitRepo({ "src/old.ts": `export function old(x: any) {\n  throw x.makeError();\n}\n` });
    fx.write(
      "callsign.config.json",
      JSON.stringify({ namespace: "APP", include: ["src/**/*.ts"], enforcement: "baseline" }),
    );
    await fx.cli("generate");
    await fx.cli("baseline");
    commitAll("baseline");

    fx.write(".callsign/baseline.json", JSON.stringify({ version: 1, entries: [] }, null, 2));
    const r = await fx.cli("check", "--changed", "--json");
    expect(r.code).toBe(1);
    expect(r.json.scope).toEqual({ mode: "full", base: "HEAD", fallbackReason: ".callsign/baseline.json changed" });
    expect(r.json.issues.map((i: any) => [i.type, i.file])).toEqual([["unresolved-error", "src/old.ts"]]);
  });

  it("falls back to a full check outside git or with an unknown base, and says so", async () => {
    fx = fixture({ "src/old.ts": OLD });
    let r = await fx.cli("check", "--changed", "--json");
    expect(r.json.scope).toMatchObject({
      mode: "full",
      fallbackReason: expect.stringContaining("not a git repository"),
    });
    expect(r.json.issues).toHaveLength(1);
    const human = await fx.cli("check", "--changed");
    expect(human.err).toContain("checking the whole project because not a git repository");

    fx.cleanup();
    gitRepo({ "src/old.ts": OLD });
    r = await fx.cli("check", "--changed", "no-such-branch", "--json");
    expect(r.json.scope).toEqual({
      mode: "full",
      base: "no-such-branch",
      fallbackReason: "git revision no-such-branch was not found",
    });
    expect(r.json.issues).toHaveLength(1);

    r = await fx.cli("check", "--changed=--output=x", "--json");
    expect(r.json.scope.mode).toBe("full");
    expect(r.json.scope.fallbackReason).toContain("is not a git revision");
  });

  it("works when the project is a subdirectory of the repository", async () => {
    fx = fixture({ "app/src/old.ts": OLD, "other/x.ts": "x\n" }, null);
    fx.write("app/callsign.config.json", JSON.stringify({ namespace: "APP", include: ["src/**/*.ts"] }));
    git("init", "-q", "-b", "main");
    commitAll("base");
    fx.write("app/src/new.ts", `throw new Error("n");\n`);
    fx.write("other/x.ts", "y\n");
    const { run } = await import("../src/cli.js");
    let out = "";
    const code = await run(["--cwd", `${fx.root}/app`, "check", "--changed", "--json"], {
      out: (t) => (out += t),
      err: () => {},
    });
    const json = JSON.parse(out);
    expect(code).toBe(1);
    expect(json.scope.changedFiles).toEqual(["src/new.ts"]);
    expect(json.issues.map((i: any) => i.file)).toEqual(["src/new.ts"]);
  });
});

describe("--compact and --max-issues", () => {
  it("emits single-line JSON with deduplicated fixes and fixKey on check --json --compact", async () => {
    fx = fixture({
      "src/a.ts": `export function a() {\n  throw new Error("one");\n}\nexport function b() {\n  throw new Error("two");\n}\n`,
    });
    const compact = await fx.cli("check", "--json", "--compact");
    expect(compact.code).toBe(1);
    // Single-line JSON (only the trailing newline from Io).
    expect(compact.out.trimEnd()).not.toContain("\n");
    expect(compact.json.ok).toBe(false);
    expect(compact.json.autoFixable).toBe(true);
    expect(compact.json.issues).toHaveLength(2);
    expect(Object.keys(compact.json.fixes)).toEqual(["generate"]);
    for (const issue of compact.json.issues) {
      expect(issue.fix).toBeUndefined();
      expect(issue.fixKey).toBe("generate");
      expect(compact.json.fixes[issue.fixKey]).toMatchObject({ action: "generate", autoFixable: true });
    }

    // Passing --compact before the subcommand produces identical output.
    const beforeSub = await fx.cli("--compact", "check", "--json");
    expect(beforeSub.code).toBe(1);
    expect(beforeSub.out).toBe(compact.out);

    // Passing check emits empty fixes map.
    await fx.cli("generate");
    const okRes = await fx.cli("check", "--json", "--compact");
    expect(okRes.code).toBe(0);
    expect(okRes.out.trimEnd()).not.toContain("\n");
    expect(okRes.json).toMatchObject({ ok: true, issues: [], fixes: {} });
  });

  it("cuts 100 missing-identifier issues to under 13,000 bytes (at least 65% smaller)", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 100; i++) {
      const name = String(i).padStart(3, "0");
      files[`src/f${name}.ts`] = `export function f${name}() {\n  throw new Error("err ${name}");\n}\n`;
    }
    fx = fixture(files);
    const full = await fx.cli("check", "--json");
    const compact = await fx.cli("check", "--json", "--compact");
    expect(full.code).toBe(1);
    expect(compact.code).toBe(1);
    expect(compact.json.issues).toHaveLength(100);
    expect(compact.out.trimEnd()).not.toContain("\n");

    const fullBytes = Buffer.byteLength(full.out, "utf8");
    const compactBytes = Buffer.byteLength(compact.out, "utf8");
    expect(compactBytes).toBeLessThan(13_000);
    expect(compactBytes / fullBytes).toBeLessThan(0.35);
  });

  it("assigns deterministic non-colliding fixKeys when multiple fixes share an action", async () => {
    fx = fixture({
      "src/a.ts": `export function a() {\n  throw new Error("a");\n}\n`,
    });
    await fx.cli("generate");
    // Now add a missing-identifier AND make registry out-of-date (both have action: "generate" with different instructions).
    fx.write("src/a.ts", fx.read("src/a.ts").replace(`"a"`, `"a-changed"`));
    fx.write("src/b.ts", `export function b() {\n  throw new Error("b");\n}\n`);

    const r1 = await fx.cli("check", "--json", "--compact");
    const r2 = await fx.cli("check", "--json", "--compact");
    expect(r1.code).toBe(1);
    expect(r1.out).toBe(r2.out);
    const keys = Object.keys(r1.json.fixes);
    expect(keys).toHaveLength(2);
    for (const k of keys) expect(k).toMatch(/^generate#[0-9a-f]{8}$/);
    for (const issue of r1.json.issues) {
      expect(r1.json.fixes[issue.fixKey]).toBeDefined();
    }
    const missingIssue = r1.json.issues.find((i: any) => i.type === "missing-identifier");
    const staleIssue = r1.json.issues.find((i: any) => i.type === "registry-out-of-date");
    expect(missingIssue.fixKey).not.toBe(staleIssue.fixKey);
    expect(r1.json.fixes[missingIssue.fixKey].instructions).not.toBe(r1.json.fixes[staleIssue.fixKey].instructions);
  });

  it("omits workspaces[].issues[], sets issueCount, and avoids fix key collisions across workspace projects", async () => {
    fx = fixture(
      {
        "package.json": JSON.stringify({ name: "acme", private: true }),
        "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\n",
        "apps/web/package.json": JSON.stringify({ name: "web" }),
        "apps/web/callsign.config.json": JSON.stringify({
          namespace: "WEB",
          include: ["src/**/*.ts"],
          registry: ".callsign/web-errors.json",
        }),
        "apps/web/src/a.ts": `export function a() {\n  throw new Error("one");\n}\n`,
        "apps/api/package.json": JSON.stringify({ name: "api" }),
        "apps/api/callsign.config.json": JSON.stringify({
          namespace: "API",
          include: ["src/**/*.ts"],
          registry: ".callsign/api-errors.json",
        }),
        "apps/api/src/b.ts": `export function b() {\n  throw new Error("two");\n}\nexport function c() {\n  throw new Error("three");\n}\n`,
      },
      null,
    );
    await fx.cli("generate");
    // Cause registry-out-of-date in both projects so their FixHints differ by registryFile path.
    fx.write("apps/web/src/a.ts", fx.read("apps/web/src/a.ts").replace(`"one"`, `"one-mod"`));
    fx.write(
      "apps/api/src/b.ts",
      fx.read("apps/api/src/b.ts").replace(`"two"`, `"two-mod"`).replace(`"three"`, `"three-mod"`),
    );

    const r = await fx.cli("check", "--json", "--compact");
    expect(r.code).toBe(1);
    expect(r.out.trimEnd()).not.toContain("\n");
    expect(r.json.issues).toHaveLength(3);
    expect(r.json.workspaces).toHaveLength(2);

    const byDir = Object.fromEntries(r.json.workspaces.map((w: any) => [w.dir, w]));
    expect(byDir["apps/web"].issues).toBeUndefined();
    expect(byDir["apps/web"].issueCount).toBe(1);
    expect(byDir["apps/api"].issues).toBeUndefined();
    expect(byDir["apps/api"].issueCount).toBe(2);

    // Distinct registryFile paths produce distinct entries in fixes.
    const webIssue = r.json.issues.find((i: any) => i.workspace === "apps/web");
    const apiIssue = r.json.issues.find((i: any) => i.workspace === "apps/api");
    expect(webIssue.fix).toBeUndefined();
    expect(apiIssue.fix).toBeUndefined();
    expect(webIssue.fixKey).not.toBe(apiIssue.fixKey);
    expect(r.json.fixes[webIssue.fixKey].instructions).toContain(".callsign/web-errors.json");
    expect(r.json.fixes[apiIssue.fixKey].instructions).toContain(".callsign/api-errors.json");
  });

  it("truncates issues with --max-issues while computing ok, autoFixable, and summary on the full list", async () => {
    const lines =
      Array.from({ length: 50 }, (_, i) => `export function f${i}() { throw new Error("e${i}"); }`).join("\n") + "\n";
    fx = fixture({ "src/many.ts": lines });

    const r = await fx.cli("check", "--json", "--max-issues", "10");
    expect(r.code).toBe(1);
    expect(r.json.ok).toBe(false);
    expect(r.json.autoFixable).toBe(true);
    expect(r.json.summary.errorLocations).toBe(50);
    expect(r.json.issues).toHaveLength(10);
    expect(r.json.truncated).toEqual({
      totalIssues: 50,
      omittedIssues: 40,
      countsByType: { "missing-identifier": 40 },
    });

    // When --max-issues >= total issues, truncated is omitted.
    const notTruncated = await fx.cli("check", "--json", "--max-issues", "50");
    expect(notTruncated.json.issues).toHaveLength(50);
    expect(notTruncated.json.truncated).toBeUndefined();

    // Combining --compact and --max-issues preserves all referenced fix entries.
    const compactTrunc = await fx.cli("check", "--json", "--compact", "--max-issues", "5");
    expect(compactTrunc.code).toBe(1);
    expect(compactTrunc.out.trimEnd()).not.toContain("\n");
    expect(compactTrunc.json.issues).toHaveLength(5);
    expect(compactTrunc.json.truncated).toEqual({
      totalIssues: 50,
      omittedIssues: 45,
      countsByType: { "missing-identifier": 45 },
    });
    for (const issue of compactTrunc.json.issues) {
      expect(compactTrunc.json.fixes[issue.fixKey]).toBeDefined();
    }
  });

  it("keeps autoFixable false when a non-auto-fixable issue is omitted by --max-issues", async () => {
    fx = fixture({
      "src/a.ts": `export function a() {\n  throw new Error("one");\n}\nexport function b() {\n  throw new Error("two");\n}\n`,
      "src/z.ts": `${RUNTIME}export function z() {\n  throw identify(new Error("bad"), "OTHER-1");\n}\n`,
    });
    const r = await fx.cli("check", "--json", "--max-issues", "1");
    expect(r.code).toBe(1);
    expect(r.json.ok).toBe(false);
    expect(r.json.autoFixable).toBe(false);
    expect(r.json.issues).toHaveLength(1);
    expect(r.json.truncated).toEqual({
      totalIssues: 3,
      omittedIssues: 2,
      countsByType: { "invalid-identifier": 1, "missing-identifier": 1 },
    });
  });

  it("rejects non-positive or non-integer --max-issues with exit code 2 and usage", async () => {
    fx = fixture({ "src/a.ts": `export const a = 1;\n` });
    for (const bad of ["0", "-1", "1.5", "abc", ""]) {
      const r = await fx.cli("check", "--json", "--max-issues", bad);
      expect(r.code, bad).toBe(2);
      expect(r.err, bad).toBe("");
      expect(r.json.ok, bad).toBe(false);
      expect(r.json.error.type, bad).toBe("usage");
      expect(r.json.error.details, bad).toEqual([]);
    }

    const compactErr = await fx.cli("--json", "--compact", "check", "--max-issues", "0");
    expect(compactErr.code).toBe(2);
    expect(compactErr.err).toBe("");
    expect(compactErr.out.trimEnd()).not.toContain("\n");
    expect(compactErr.json).toMatchObject({
      schemaVersion: 1,
      command: "check",
      ok: false,
      error: { type: "usage", details: [] },
    });
  });

  it("emits single-line JSON on scan --json --compact and leaves text output unchanged", async () => {
    fx = fixture({ "src/a.ts": `export function a() {\n  throw new Error("one");\n}\n` });
    const scanCompact = await fx.cli("scan", "--json", "--compact");
    expect(scanCompact.code).toBe(0);
    expect(scanCompact.out.trimEnd()).not.toContain("\n");
    expect(scanCompact.json).toMatchObject({ schemaVersion: 1, command: "scan", ok: true });

    const textNormal = await fx.cli("check");
    const textWithCompact = await fx.cli("check", "--compact");
    expect(textWithCompact.code).toBe(textNormal.code);
    expect(textWithCompact.out).toBe(textNormal.out);
  });
});
