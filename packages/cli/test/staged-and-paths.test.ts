import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixture, type Fixture } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const ajv = new Ajv2020({ allErrors: true, strict: true });
const checkResultSchema = JSON.parse(readFileSync(join(REPO_ROOT, "spec/schemas/check-result.schema.json"), "utf8"));
const validateCheckResult = ajv.compile(checkResultSchema);

function expectValidCheckResult(doc: unknown): void {
  const ok = validateCheckResult(doc);
  expect(ok, JSON.stringify(validateCheckResult.errors, null, 2)).toBe(true);
}

let fx: Fixture;
afterEach(() => fx?.cleanup());

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

const commitAll = (cwd: string, msg: string) => {
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", msg);
};

const initGitRepo = (files: Record<string, string>, config?: Record<string, unknown> | null) => {
  fx = fixture(files, config);
  git(fx.root, "init", "-q", "-b", "main");
  commitAll(fx.root, "initial");
  return fx;
};

const throws = (msg: string, fn = "f") => `export function ${fn}() {\n  throw new Error("${msg}");\n}\n`;
const identified = (code: string, msg: string, fn = "f") =>
  `import { identify } from "@callsign/runtime";\nexport function ${fn}() {\n  throw identify(new Error("${msg}"), "${code}");\n}\n`;

describe("callsign check --staged", () => {
  it("ignores unstaged edits and untracked files, failing only on staged issues", async () => {
    initGitRepo({
      "src/ok.ts": "export const ok = 1;\n",
      "src/old.ts": throws("old debt", "old"),
    });

    // Stage a clean edit; leave an unstaged edit and an untracked file with unidentified throws.
    fx.write("src/ok.ts", "export const ok = 2;\n");
    git(fx.root, "add", "src/ok.ts");
    fx.write("src/old.ts", throws("unstaged debt", "old"));
    fx.write("src/untracked.ts", throws("untracked error", "untracked"));

    const pass = await fx.cli("check", "--staged", "--json");
    expect(pass.code).toBe(0);
    expect(pass.json.ok).toBe(true);
    expect(pass.json.scope).toEqual({ mode: "staged", stagedFiles: ["src/ok.ts"], hiddenIssues: 2 });
    expectValidCheckResult(pass.json);

    // Now stage a file with an unidentified error.
    fx.write("src/staged-bad.ts", throws("staged error", "stagedBad"));
    git(fx.root, "add", "src/staged-bad.ts");

    const fail = await fx.cli("check", "--staged", "--json");
    expect(fail.code).toBe(1);
    expect(fail.json.ok).toBe(false);
    expect(fail.json.scope).toEqual({
      mode: "staged",
      stagedFiles: ["src/ok.ts", "src/staged-bad.ts"],
      hiddenIssues: 2,
    });
    expect(fail.json.issues.map((i: any) => [i.type, i.file])).toEqual([["missing-identifier", "src/staged-bad.ts"]]);
    expectValidCheckResult(fail.json);

    const text = await fx.cli("check", "--staged");
    expect(text.code).toBe(1);
    expect(text.out).toContain("2 staged files; 2 issues in unstaged files not shown");
  });

  it("works on an unborn HEAD (fresh git repo with staged files and zero commits)", async () => {
    fx = fixture({
      "src/staged.ts": "export const a = 1;\n",
      "src/unstaged.ts": throws("unstaged", "u"),
    });
    git(fx.root, "init", "-q", "-b", "main");
    git(fx.root, "add", "src/staged.ts");

    const r = await fx.cli("check", "--staged", "--json");
    expect(r.code).toBe(0);
    expect(r.json.scope).toEqual({ mode: "staged", stagedFiles: ["src/staged.ts"], hiddenIssues: 1 });
    expectValidCheckResult(r.json);
  });

  it("catches staged file deletions as registry-out-of-date", async () => {
    initGitRepo({
      "src/a.ts": identified("APP-00000001", "alpha", "alpha"),
      "src/b.ts": identified("APP-00000002", "beta", "beta"),
    });
    await fx.cli("generate");
    commitAll(fx.root, "registered");

    git(fx.root, "rm", "-q", "src/b.ts");
    const r = await fx.cli("check", "--staged", "--json");
    expect(r.code).toBe(1);
    expect(r.json.scope.mode).toBe("staged");
    expect(r.json.scope.stagedFiles).toEqual(["src/b.ts"]);
    expect(r.json.issues.map((i: any) => [i.type, i.file])).toEqual([["registry-out-of-date", "src/b.ts"]]);
  });

  it("still reports ALWAYS_REPORTED repository-wide errors such as invalid registry or parse error", async () => {
    initGitRepo({
      "src/ok.ts": "export const ok = 1;\n",
      "src/broken.ts": "export function broken( { return ;",
    });
    fx.write("src/ok.ts", "export const ok = 2;\n");
    git(fx.root, "add", "src/ok.ts");

    const parseFail = await fx.cli("check", "--staged", "--json");
    expect(parseFail.code).toBe(1);
    expect(parseFail.json.issues.map((i: any) => i.type)).toContain("parse-error");

    // Fix syntax, corrupt registry instead.
    fx.write("src/broken.ts", "export const fixed = true;\n");
    fx.write(".callsign/errors.json", "{ not json");
    const regFail = await fx.cli("check", "--staged", "--json");
    expect(regFail.code).toBe(1);
    expect(regFail.json.issues.map((i: any) => i.type)).toContain("registry-invalid");
  });

  it("falls back to full check when callsign.config.json or baseline is staged, or outside git", async () => {
    initGitRepo(
      { "src/old.ts": `export function old(x: any) {\n  throw x.make();\n}\n` },
      { namespace: "APP", include: ["src/**/*.ts"], enforcement: "baseline" },
    );
    await fx.cli("generate");
    await fx.cli("baseline");
    commitAll(fx.root, "baseline");

    fx.write(
      "callsign.config.json",
      JSON.stringify({ namespace: "APP", include: ["src/**/*.ts"], enforcement: "baseline" }, null, 2),
    );
    git(fx.root, "add", "callsign.config.json");
    const cfgFallback = await fx.cli("check", "--staged", "--json");
    expect(cfgFallback.json.scope).toEqual({
      mode: "full",
      base: null,
      fallbackReason: "callsign.config.json is staged",
    });
    git(fx.root, "reset", "-q", "HEAD", "--", "callsign.config.json");

    fx.write(".callsign/baseline.json", JSON.stringify({ version: 1, entries: [] }, null, 2));
    git(fx.root, "add", ".callsign/baseline.json");
    const baseFallback = await fx.cli("check", "--staged", "--json");
    expect(baseFallback.code).toBe(1);
    expect(baseFallback.json.scope).toEqual({
      mode: "full",
      base: null,
      fallbackReason: ".callsign/baseline.json is staged",
    });
    expectValidCheckResult(baseFallback.json);

    // Outside git: falls back to full check with reason.
    fx.cleanup();
    fx = fixture({ "src/a.ts": throws("debt", "a") });
    const noGit = await fx.cli("check", "--staged", "--json");
    expect(noGit.code).toBe(1);
    expect(noGit.json.scope).toMatchObject({
      mode: "full",
      base: null,
      fallbackReason: expect.stringContaining("not a git repository"),
    });
  });
});

describe("callsign check [paths...]", () => {
  it("exits 0 when targeted files are valid even if other files have unidentified errors", async () => {
    fx = fixture({
      "src/orders.ts": identified("APP-00000001", "order failed", "order"),
      "src/billing.ts": "export const ok = true;\n",
      "src/debt.ts": throws("unrelated debt", "debt"),
    });
    // Register only APP-00000001 so orders.ts is valid.
    fx.write(
      ".callsign/errors.json",
      JSON.stringify({
        schemaVersion: 1,
        namespace: "APP",
        errors: {
          "APP-00000001": {
            status: "active",
            file: "src/orders.ts",
            symbol: "order",
            kind: "Error",
            message: "order failed",
          },
        },
      }),
    );

    const r = await fx.cli("check", "src/orders.ts", "src/billing.ts", "--json");
    expect(r.code).toBe(0);
    expect(r.json.ok).toBe(true);
    expect(r.json.scope).toEqual({ mode: "paths", paths: ["src/billing.ts", "src/orders.ts"], hiddenIssues: 1 });
    expectValidCheckResult(r.json);

    // Absolute paths inside root (lint-staged style) also work.
    const abs = await fx.cli("check", join(fx.root, "src/orders.ts"), "--json");
    expect(abs.code).toBe(0);
    expect(abs.json.scope).toEqual({ mode: "paths", paths: ["src/orders.ts"], hiddenIssues: 1 });
  });

  it("supports directory targeting and preserves cross-file duplicate detection", async () => {
    fx = fixture({
      "src/orders/create.ts": identified("APP-00000001", "dup copy", "createOrder"),
      "src/billing/charge.ts": identified("APP-00000001", "original", "charge"),
      "src/legacy/old.ts": throws("legacy debt", "old"),
    });
    fx.write(
      ".callsign/errors.json",
      JSON.stringify({
        schemaVersion: 1,
        namespace: "APP",
        errors: {
          "APP-00000001": {
            status: "active",
            file: "src/billing/charge.ts",
            symbol: "charge",
            kind: "Error",
            message: "original",
          },
        },
      }),
    );

    const r = await fx.cli("check", "src/orders", "--json");
    expect(r.code).toBe(1);
    expect(r.json.scope).toEqual({ mode: "paths", paths: ["src/orders"], hiddenIssues: 2 });
    expect(r.json.issues.map((i: any) => [i.type, i.file])).toEqual([["duplicate-identifier", "src/orders/create.ts"]]);
    expectValidCheckResult(r.json);
  });

  it("falls back to full check when config or baseline is targeted, and rejects outside-root paths with exit 2", async () => {
    fx = fixture({ "src/a.ts": throws("debt", "a") });

    const cfg = await fx.cli("check", "callsign.config.json", "--json");
    expect(cfg.code).toBe(1);
    expect(cfg.json.scope).toEqual({ mode: "full", base: null, fallbackReason: "callsign.config.json was targeted" });

    const outsideRel = await fx.cli("check", "../outside.ts", "--json");
    expect(outsideRel.code).toBe(2);
    expect(outsideRel.json.error.type).toBe("outside-project");

    const outsideAbs = await fx.cli("check", resolve(fx.root, "..", "outside.ts"), "--json");
    expect(outsideAbs.code).toBe(2);
    expect(outsideAbs.json.error.type).toBe("outside-project");

    const empty = await fx.cli("check", "", "--json");
    expect(empty.code).toBe(2);
    expect(empty.json.error.type).toBe("config-invalid");
  });
});

describe("callsign generate --staged and [paths...]", () => {
  it("modifies only targeted files, keeps cross-file resolution, and never retires untouched codes", async () => {
    fx = fixture({
      "src/errors.ts": "export class DomainError extends Error {}\n",
      "src/orders.ts": `import { DomainError } from "./errors.js";\nexport function createOrder() {\n  throw new DomainError("order bad");\n}\n`,
      "src/billing.ts": throws("billing bad", "charge"),
      "src/untouched.ts": identified("APP-00000099", "untouched", "keepMe"),
    });
    // Start with APP-00000099 active in the registry.
    fx.write(
      ".callsign/errors.json",
      JSON.stringify({
        schemaVersion: 1,
        namespace: "APP",
        errors: {
          "APP-00000099": {
            status: "active",
            file: "src/untouched.ts",
            symbol: "keepMe",
            kind: "Error",
            message: "untouched",
          },
        },
      }),
    );
    // Simulate an unstaged deletion of the throw in src/untouched.ts.
    fx.write("src/untouched.ts", "export function keepMe() { return 1; }\n");

    const billingBefore = fx.read("src/billing.ts");
    const r = await fx.cli("generate", "src/orders.ts", "--json");
    expect(r.code).toBe(0);
    expect(r.json.ok).toBe(true);
    expect(r.json.scope).toEqual({ mode: "paths", paths: ["src/orders.ts"] });
    expect(r.json.filesChanged).toEqual(["src/orders.ts"]);
    expect(r.json.assigned).toHaveLength(1);
    expect(r.json.assigned[0].kind).toBe("DomainError");

    // Untouched files were not modified.
    expect(fx.read("src/billing.ts")).toBe(billingBefore);

    // Registry contains the newly generated code AND did NOT retire APP-00000099 from untouched.ts!
    const reg = JSON.parse(fx.read(".callsign/errors.json"));
    expect(reg.errors["APP-00000099"].status).toBe("active");
    expect(reg.errors[r.json.assigned[0].code]).toMatchObject({
      status: "active",
      file: "src/orders.ts",
      kind: "DomainError",
    });
  });

  it("supports generate --staged and rejects non-git directories with exit 2", async () => {
    initGitRepo({
      "src/a.ts": throws("alpha", "alpha"),
      "src/b.ts": throws("beta", "beta"),
    });
    // Modify and stage only src/a.ts.
    fx.write("src/a.ts", throws("alpha staged", "alpha"));
    git(fx.root, "add", "src/a.ts");

    const bBefore = fx.read("src/b.ts");
    const r = await fx.cli("generate", "--staged", "--json");
    expect(r.code).toBe(0);
    expect(r.json.scope).toEqual({ mode: "staged", stagedFiles: ["src/a.ts"] });
    expect(r.json.filesChanged).toEqual(["src/a.ts"]);
    expect(r.json.assigned).toHaveLength(1);
    expect(fx.read("src/b.ts")).toBe(bBefore);

    // Non-git directory fails with exit 2 without touching files.
    fx.cleanup();
    fx = fixture({ "src/a.ts": throws("alpha", "alpha") });
    const aBefore = fx.read("src/a.ts");
    const noGit = await fx.cli("generate", "--staged", "--json");
    expect(noGit.code).toBe(2);
    expect(noGit.json.error.type).toBe("config-invalid");
    expect(fx.read("src/a.ts")).toBe(aBefore);
  });
});

describe("conflicting scope flags fail with exit code 2", () => {
  it("rejects conflicting check and generate scope combinations", async () => {
    fx = fixture({ "src/a.ts": "export const a = 1;\n" });

    const cases: string[][] = [
      ["check", "--staged", "--changed", "--json"],
      ["check", "--staged", "src/a.ts", "--json"],
      ["check", "src/a.ts", "--changed", "--json"],
      ["check", "--fix", "--staged", "--json"],
      ["check", "--fix", "src/a.ts", "--json"],
      ["generate", "--staged", "src/a.ts", "--json"],
    ];
    for (const args of cases) {
      const r = await fx.cli(...args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.json.error.type, args.join(" ")).toBe("config-invalid");
    }

    // Also verify non-JSON text mode exits 2 with a clear message on stderr.
    const text = await fx.cli("check", "--staged", "--changed");
    expect(text.code).toBe(2);
    expect(text.err).toContain("--staged and --changed cannot be used together");
  });
});

describe("workspace --staged and positional paths", () => {
  function makeWorkspace(): Fixture {
    const f = fixture({}, null);
    f.write("package.json", JSON.stringify({ name: "mono", private: true }));
    f.write("pnpm-workspace.yaml", "packages:\n  - 'apps/*'\n");
    f.write("README.md", "# Mono\n");
    for (const [dir, ns] of [
      ["api", "API"],
      ["web", "WEB"],
    ] as const) {
      f.write(`apps/${dir}/package.json`, JSON.stringify({ name: dir }));
      f.write(`apps/${dir}/callsign.config.json`, JSON.stringify({ namespace: ns, include: ["src/**/*.ts"] }));
      f.write(`apps/${dir}/src/index.ts`, throws(`${dir} error`, `${dir}Fn`));
    }
    return f;
  }

  it("routes --staged and positional paths to owning workspace packages with workspace-relative paths", async () => {
    fx = makeWorkspace();
    git(fx.root, "init", "-q", "-b", "main");
    commitAll(fx.root, "initial");

    // Stage only a new file in apps/api while leaving an unstaged bad file in apps/web.
    fx.write("apps/api/src/staged.ts", throws("api staged", "apiStaged"));
    git(fx.root, "add", "apps/api/src/staged.ts");
    fx.write("apps/web/src/unstaged.ts", throws("web unstaged", "webUnstaged"));

    const stagedCheck = await fx.cli("check", "--staged", "--json");
    expect(stagedCheck.code).toBe(1);
    expect(stagedCheck.json.issues.map((i: any) => [i.workspace, i.file])).toEqual([
      ["apps/api", "apps/api/src/staged.ts"],
    ]);
    expectValidCheckResult(stagedCheck.json);

    // Generate only staged files across workspace.
    const stagedGen = await fx.cli("generate", "--staged", "--json");
    expect(stagedGen.code).toBe(0);
    const byDir = Object.fromEntries(stagedGen.json.workspaces.map((w: any) => [w.dir, w]));
    expect(byDir["apps/api"].filesChanged).toEqual(["src/staged.ts"]);
    expect(byDir["apps/api"].scope).toEqual({ mode: "staged", stagedFiles: ["src/staged.ts"] });
    expect(byDir["apps/web"].filesChanged).toEqual([]);
    expect(byDir["apps/web"].scope).toEqual({ mode: "staged", stagedFiles: [] });

    // Positional paths: pass a clean file in apps/api plus root README.md.
    const posCheck = await fx.cli("check", "apps/api/src/staged.ts", "README.md", "--json");
    expect(posCheck.code).toBe(0);
    expect(posCheck.json.ok).toBe(true);
    expectValidCheckResult(posCheck.json);

    // Positional path targeting apps/web/src/unstaged.ts reports workspace-relative path.
    const webCheck = await fx.cli("check", "apps/web/src/unstaged.ts", "--json");
    expect(webCheck.code).toBe(1);
    expect(webCheck.json.issues.map((i: any) => [i.workspace, i.file])).toEqual([
      ["apps/web", "apps/web/src/unstaged.ts"],
    ]);

    // Positional path outside workspace root fails with exit 2.
    const outside = await fx.cli("check", "../escape.ts", "--json");
    expect(outside.code).toBe(2);
    expect(outside.json.error.type).toBe("outside-project");
  });
});

describe("root .pre-commit-hooks.yaml", () => {
  it("defines valid filename-based and staged pre-commit hooks without shell wrappers", () => {
    const content = readFileSync(join(REPO_ROOT, ".pre-commit-hooks.yaml"), "utf8").replace(/\r\n/g, "\n");
    expect(content).toContain("- id: callsign-check");
    expect(content).toContain("entry: callsign check\n");
    expect(content).toContain("pass_filenames: true");
    expect(content).toContain("- id: callsign-check-staged");
    expect(content).toContain("entry: callsign check --staged\n");
    expect(content).toContain("pass_filenames: false");
    expect(content).not.toMatch(/\b(bash|sh)\s+-c\b/);
  });
});
