import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CheckResult } from "../src/check.js";
import { run } from "../src/cli.js";
import { escapeGithubMessage, escapeGithubProperty, formatGithub } from "../src/github.js";
import { fixture, type Fixture } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

let fx: Fixture;
afterEach(() => fx?.cleanup());

function runCliIn(cwd: string, ...args: string[]) {
  let out = "";
  let err = "";
  return run(["--cwd", cwd, ...args], {
    out: (t) => (out += `${t}\n`),
    err: (t) => (err += `${t}\n`),
  }).then((code) => ({ code, out, err }));
}

function initGitRepo(dir: string): void {
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, stdio: "ignore" });
}

describe("GitHub Actions workflow command reporter (--format github)", () => {
  it("escapes %, CR, LF, :, and , in property values and %, CR, LF in messages", () => {
    expect(escapeGithubProperty("100%:a,b\r\nc")).toBe("100%25%3Aa%2Cb%0D%0Ac");
    expect(escapeGithubMessage("100%\r\n::warning::injected")).toBe("100%25%0D%0A::warning::injected");
  });

  it("emits empty stdout and exits 0 on a passing check", async () => {
    fx = fixture({
      "src/a.ts": `import { identify } from "@callsign/runtime";\nexport function f() {\n  throw identify(new Error("boom"), "APP-00000001");\n}\n`,
    });
    expect((await fx.cli("generate")).code).toBe(0);

    const r = await fx.cli("check", "--format", "github");
    expect(r.code).toBe(0);
    expect(r.out).toBe("");
    expect(r.err).toBe("");
  });

  it("emits one escaped ::error line per missing, invalid, or duplicate identifier", async () => {
    fx = fixture({
      "src/missing.ts": `export function a() {\n  throw new Error("missing");\n}\n`,
      "src/invalid.ts": `import { identify } from "@callsign/runtime";\nexport function b() {\n  throw identify(new Error("bad"), "WRONG-00000001");\n}\n`,
      "src/dup.ts": [
        `import { identify } from "@callsign/runtime";`,
        `export function c(flag: boolean) {`,
        `  if (flag) throw identify(new Error("one"), "APP-00000001");`,
        `  throw identify(new Error("two"), "APP-00000001");`,
        `}`,
      ].join("\n"),
    });

    const r = await fx.cli("check", "--format", "github");
    expect(r.code).toBe(1);
    expect(r.err).toBe("");

    const lines = r.out.trim().split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(4);
    expect(
      lines.some((l) => /^::error file=src\/missing\.ts,line=2,title=Callsign \(missing-identifier\)::/.test(l)),
    ).toBe(true);
    expect(
      lines.some((l) => /^::error file=src\/invalid\.ts,line=3,title=Callsign \(invalid-identifier\)::/.test(l)),
    ).toBe(true);
    expect(
      lines.some((l) => /^::error file=src\/dup\.ts,line=3,title=Callsign \(duplicate-identifier\)::/.test(l)),
    ).toBe(true);
    expect(
      lines.some((l) => /^::error file=src\/dup\.ts,line=4,title=Callsign \(duplicate-identifier\)::/.test(l)),
    ).toBe(true);
  });

  it("omits line when missing and omits file and line when an issue has neither", () => {
    const synthetic: CheckResult = {
      ok: false,
      autoFixable: false,
      issues: [
        {
          type: "missing-identifier",
          file: "src/a:b,c%1.ts",
          line: 12,
          message: "Missing 100%\n::warning::spoof",
          fix: {
            action: "generate",
            command: "callsign generate --json",
            autoFixable: true,
            instructions: "Run generate\r\nnow.",
          },
        },
        {
          type: "registry-missing",
          file: ".callsign\\errors.json",
          message: "Registry file does not exist",
          fix: {
            action: "generate",
            command: "callsign generate --json",
            autoFixable: true,
            instructions: "Run generate.",
          },
        },
        {
          type: "integrity-base-unavailable",
          message: "Could not read base registry",
          fix: { action: "fetch-base-history", command: null, autoFixable: false, instructions: "Fetch base history." },
        },
      ],
      summary: {
        filesAnalyzed: 1,
        errorLocations: 1,
        identified: 0,
        ambiguous: 0,
        throws: {
          total: 0,
          newErrors: 0,
          registered: 0,
          unregistered: 0,
          ambiguous: 0,
          rethrows: 0,
          otherSkipped: 0,
          skipped: [],
        },
      },
      scope: { mode: "full", base: null, fallbackReason: null },
      enforcement: "default",
      strict: false,
      baseline: null,
      integrity: null,
    };

    const output = formatGithub(synthetic, { repoPrefix: "packages\\web\\" });
    const lines = output.split("\n");
    expect(lines).toEqual([
      "::error file=packages/web/src/a%3Ab%2Cc%251.ts,line=12,title=Callsign (missing-identifier)::Missing 100%25%0A::warning::spoof Fix: Run generate%0D%0Anow.",
      "::error file=packages/web/.callsign/errors.json,title=Callsign (registry-missing)::Registry file does not exist Fix: Run generate.",
      "::error title=Callsign (integrity-base-unavailable)::Could not read base registry Fix: Fetch base history.",
    ]);

    const normalized = formatGithub(synthetic, { repoPrefix: "././packages/web///" });
    expect(normalized.split("\n")[0]).toBe(lines[0]);

    const emptyPrefix = formatGithub(synthetic, { repoPrefix: "././" });
    expect(emptyPrefix.split("\n")[0]).toBe(
      "::error file=src/a%3Ab%2Cc%251.ts,line=12,title=Callsign (missing-identifier)::Missing 100%25%0A::warning::spoof Fix: Run generate%0D%0Anow.",
    );

    const start = performance.now();
    const slashHeavy = formatGithub(synthetic, { repoPrefix: `${"/".repeat(50_000)}pkg///` });
    expect(performance.now() - start).toBeLessThan(1_000);
    expect(slashHeavy.split("\n")[0]).toContain("file=/pkg/src/a%3Ab%2Cc%251.ts,");
  });

  it("resolves --cwd paths relative to the git repository root and falls back outside git", async () => {
    fx = fixture({}, null);
    const pkgDir = join(fx.root, "packages/api");
    mkdirSync(join(pkgDir, "src"), { recursive: true });
    fx.write("packages/api/callsign.config.json", JSON.stringify({ namespace: "API", include: ["src/**/*.ts"] }));
    fx.write("packages/api/src/handler.ts", `export function handle() {\n  throw new Error("unidentified");\n}\n`);

    // Outside a git repository: falls back to project-relative POSIX path without failing.
    const outsideGit = await runCliIn(pkgDir, "check", "--format", "github");
    expect(outsideGit.code).toBe(1);
    expect(outsideGit.out.trim()).toMatch(
      /^::error file=src\/handler\.ts,line=2,title=Callsign \(missing-identifier\)::/,
    );

    // Inside a git repository: resolves relative to the git repository root.
    initGitRepo(fx.root);
    const insideGit = await runCliIn(pkgDir, "check", "--format", "github");
    expect(insideGit.code).toBe(1);
    expect(insideGit.out.trim()).toMatch(
      /^::error file=packages\/api\/src\/handler\.ts,line=2,title=Callsign \(missing-identifier\)::/,
    );
  });

  it("resolves multi-project workspace paths from the git repository root", async () => {
    fx = fixture({}, null);
    initGitRepo(fx.root);
    const wsRoot = join(fx.root, "services");
    fx.write("services/package.json", JSON.stringify({ name: "root", private: true }));
    fx.write("services/pnpm-workspace.yaml", "packages:\n  - 'apps/*'\n");
    fx.write("services/apps/api/package.json", JSON.stringify({ name: "api" }));
    fx.write("services/apps/api/callsign.config.json", JSON.stringify({ namespace: "API", include: ["src/**/*.ts"] }));
    fx.write("services/apps/api/src/handler.ts", `export function apiErr() {\n  throw new Error("api fail");\n}\n`);
    fx.write("services/apps/web/package.json", JSON.stringify({ name: "web" }));
    fx.write("services/apps/web/callsign.config.json", JSON.stringify({ namespace: "WEB", include: ["src/**/*.ts"] }));
    fx.write("services/apps/web/src/page.ts", `export function webErr() {\n  throw new Error("web fail");\n}\n`);

    const r = await runCliIn(wsRoot, "check", "--format", "github");
    expect(r.code).toBe(1);
    const lines = r.out.trim().split("\n");
    expect(
      lines.some((l) =>
        /^::error file=services\/apps\/api\/src\/handler\.ts,line=2,title=Callsign \(missing-identifier\)::/.test(l),
      ),
    ).toBe(true);
    expect(
      lines.some((l) =>
        /^::error file=services\/apps\/web\/src\/page\.ts,line=2,title=Callsign \(missing-identifier\)::/.test(l),
      ),
    ).toBe(true);
  });

  it("fails fast with ConfigError when --json is combined with --format github", async () => {
    fx = fixture({
      "src/a.ts": `export function a() {\n  throw new Error("boom");\n}\n`,
    });

    const conflict = await fx.cli("check", "--json", "--format", "github");
    expect(conflict.code).toBe(2);
    expect(conflict.json.error.type).toBe("config-invalid");
    expect(conflict.json.error.message).toContain("--json cannot be used together with --format github");

    const invalid = await fx.cli("check", "--format", "invalid-fmt");
    expect(invalid.code).toBe(2);
    expect(invalid.err).toContain('"github"');
  });
});
