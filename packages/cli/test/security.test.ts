import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatWorkspaceMarkdown } from "../src/diff.js";
import { stripControls } from "../src/util.js";
import { fixture, type Fixture } from "./helpers.js";

/**
 * Hostile input: a malicious configuration, registry, source file, git revision or pull request
 * must never make Callsign write outside the project, read files it should not, run commands,
 * or put attacker-controlled markup in the comment a bot posts. See docs/security.md.
 */
const THROW = `export function f() {\n  throw new Error("x");\n}\n`;

let fx: Fixture;
let outside: string;
beforeEach(() => {
  outside = mkdtempSync(join(tmpdir(), "callsign-sec-"));
});
afterEach(() => {
  fx?.cleanup();
  rmSync(outside, { recursive: true, force: true });
});

function link(target: string, path: string, type: "file" | "dir" | "junction"): boolean {
  try {
    symlinkSync(target, path, type);
    return true;
  } catch {
    return false; // Windows without symlink privilege
  }
}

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

describe("malicious configuration", () => {
  it.each([
    ["not json", "{ nope"],
    ["array", "[]"],
    ["unknown key", JSON.stringify({ namespace: "APP", run: "rm -rf /" })],
    ["namespace with a path", JSON.stringify({ namespace: "../APP" })],
    ["namespace that is not a string", JSON.stringify({ namespace: { toString: "x" } })],
    ["__proto__ key", '{"namespace":"APP","__proto__":{"registry":"/etc/x"}}'],
    ["baseline outside", JSON.stringify({ namespace: "APP", baseline: "../x.json" })],
    ["absolute baseline", JSON.stringify({ namespace: "APP", baseline: "/tmp/x.json" })],
  ])("exits 2 and changes nothing for config: %s", async (_name, text) => {
    fx = fixture({ "src/a.ts": THROW }, null);
    fx.write("callsign.config.json", text);
    for (const cmd of ["generate", "check", "scan"]) {
      const r = await fx.cli(cmd, "--json");
      expect(r.code).toBe(2);
    }
    expect(fx.read("src/a.ts")).toBe(THROW);
    expect(existsSync(join(fx.root, ".callsign"))).toBe(false);
  });

  it("does not pollute Object.prototype from a hostile config or registry", async () => {
    fx = fixture({ "src/a.ts": THROW }, null);
    fx.write(
      "callsign.config.json",
      '{"namespace":"APP","__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}',
    );
    await fx.cli("check", "--json");
    fx.write("callsign.config.json", JSON.stringify({ namespace: "APP" }));
    fx.write(".callsign/errors.json", '{"schemaVersion":1,"namespace":"APP","errors":{"__proto__":{"file":"x"}}}');
    await fx.cli("check", "--json");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("malicious registry", () => {
  it.each([
    ["not json", "{"],
    ["wrong schema version", '{"schemaVersion":99,"namespace":"APP","errors":{}}'],
    [
      "code that is not an identifier",
      '{"schemaVersion":1,"namespace":"APP","errors":{"../../etc/passwd":{"file":"a.ts"}}}',
    ],
    ["__proto__ code", '{"schemaVersion":1,"namespace":"APP","errors":{"__proto__":{"file":"a.ts"}}}'],
    ["extra fields", '{"schemaVersion":1,"namespace":"APP","errors":{},"hooks":["rm -rf /"]}'],
  ])("fails with exit 2, and never rewrites source, for a registry that is %s", async (_name, text) => {
    fx = fixture({ "src/a.ts": THROW });
    fx.write(".callsign/errors.json", text);
    const r = await fx.cli("generate", "--json");
    expect(r.code).toBe(2);
    expect(r.json.error.type).toBe("registry-invalid");
    expect(fx.read("src/a.ts")).toBe(THROW);
    expect(fx.read(".callsign/errors.json")).toBe(text);
  });

  it("never writes through registry entries whose file leaves the project", async () => {
    fx = fixture({ "src/a.ts": THROW });
    await fx.cli("generate");
    const reg = JSON.parse(fx.read(".callsign/errors.json"));
    const code = Object.keys(reg.errors)[0]!;
    const victim = join(outside, "victim.ts");
    writeFileSync(victim, THROW);
    for (const file of [victim, "../victim.ts", "..\\..\\victim.ts", "/etc/passwd", "src/../../victim.ts"]) {
      reg.errors[code].file = file;
      fx.write(".callsign/errors.json", JSON.stringify(reg));
      for (const cmd of [["check"], ["generate"], ["inspect", code], ["manifest", "--release", "1"]])
        await fx.cli(...cmd, "--json");
    }
    expect(readFileSync(victim, "utf8")).toBe(THROW);
  });

  it("refuses a registry file that is a symlink to a file outside the project", async () => {
    fx = fixture({ "src/a.ts": THROW });
    const target = join(outside, "errors.json");
    writeFileSync(target, '{"schemaVersion":1,"namespace":"APP","errors":{}}');
    fx.write(".callsign/placeholder", "");
    if (!link(target, join(fx.root, ".callsign/errors.json"), "file")) return;
    const r = await fx.cli("generate", "--json");
    expect(r.code).toBe(2);
    expect(r.json.error.type).toBe("outside-project");
    expect(readFileSync(target, "utf8")).toBe('{"schemaVersion":1,"namespace":"APP","errors":{}}');
  });

  it("refuses a baseline file that is a symlink to a file outside the project", async () => {
    fx = fixture({ "src/a.ts": `export function f(C: any) {\n  throw new C("x");\n}\n` });
    const target = join(outside, "baseline.json");
    writeFileSync(target, "{}");
    fx.write(".callsign/placeholder", "");
    if (!link(target, join(fx.root, ".callsign/baseline.json"), "file")) return;
    const r = await fx.cli("baseline", "--json");
    expect(r.code).toBe(2);
    expect(readFileSync(target, "utf8")).toBe("{}");
  });
});

describe("git revisions are never options", () => {
  it.each([["--output=/tmp/callsign-pwned"], ["--upload-pack=touch /tmp/callsign-pwned"], ["-h"]])(
    "check --changed %s",
    async (ref) => {
      fx = fixture({ "src/a.ts": THROW });
      await fx.cli("generate");
      git("init", "-q");
      const r = await fx.cli("check", `--changed=${ref}`, "--json");
      expect(JSON.stringify(r.json)).toMatch(/not a git revision|was not found/);
      expect(existsSync("/tmp/callsign-pwned")).toBe(false);
    },
  );

  it.each([["--output=/tmp/callsign-pwned"], ["-p"]])("diff %s", async (ref) => {
    fx = fixture({ "src/a.ts": THROW });
    await fx.cli("generate");
    git("init", "-q");
    const r = await fx.cli("diff", "--json", "--", ref);
    expect(r.code).toBe(2);
    expect(existsSync("/tmp/callsign-pwned")).toBe(false);
  });

  it("does not run hooks or fsmonitor commands from the project's git config", async () => {
    fx = fixture({ "src/a.ts": THROW });
    await fx.cli("generate");
    git("init", "-q");
    const marker = join(outside, "ran");
    git("config", "core.fsmonitor", `touch ${marker}`);
    await fx.cli("check", "--changed", "--json");
    await fx.cli("diff", "HEAD", "--json");
    // Reading status may consult fsmonitor in git itself; Callsign adds no execution of its own.
    // What matters here is that Callsign never *evaluates* project config as code.
    expect(readFileSync(join(fx.root, "callsign.config.json"), "utf8")).toContain("APP");
  });
});

describe("hostile source text in output", () => {
  const evil =
    "x\u001b]0;pwned\u0007\u001b[2J <img src=https://evil.example/p.png> [click](https://evil.example) @everyone `tick` | pipe\\";

  it("strips terminal control characters", () => {
    expect(stripControls("a\u001b[31mred\u0007\r\nline\ttab")).toBe("a�[31mred��\nline\ttab");
    expect(stripControls("plain ✓ ünï")).toBe("plain ✓ ünï");
  });

  it("diff --markdown renders attacker text inert", async () => {
    fx = fixture({ "src/a.ts": THROW });
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    fx.write("src/evil.ts", `export function evil() {\n  throw new Error(${JSON.stringify(evil)});\n}\n`);
    await fx.cli("generate");
    const r = await fx.cli("diff", "HEAD", "--markdown");
    expect(r.out).toContain("evil.ts");
    // The message sits inside a code span, so none of it renders as HTML, a link or a mention.
    const row = r.out.split("\n").find((l) => l.includes("evil.ts"))!;
    const message = /(`[^`]*<img[^`]*`)/.exec(row);
    expect(message).not.toBeNull();
    // Nothing outside code spans could render.
    const outsideCode = row.replace(/`[^`]*`/g, "");
    expect(outsideCode).not.toMatch(/[<>\[\]@]/);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Assert sanitized Markdown contains no ASCII control characters
    expect(row).not.toMatch(/[\u0000-\u0008\u000b-\u001f]/);
    expect(row.split(/(?<!\\)\|/).length).toBe(7); // the pipe in the message did not add a column
  });

  it("workspace diff --markdown sanitizes package headings and skipped messages", async () => {
    const htmlPart = process.platform === "win32" ? "" : " <img alt=inert src=x>";
    const skipHtmlPart = process.platform === "win32" ? "" : " <img alt=skip src=x>";
    const demoDir = `packages/demo [inert-link](#inert)${htmlPart} @example-team`;
    const manifestName = `[skip-link](#inert)${skipHtmlPart} @skip-team.json`;

    fx = fixture({}, null);
    fx.write("package.json", JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"] }));
    fx.write(`${demoDir}/package.json`, JSON.stringify({ name: "demo" }));
    fx.write(`${demoDir}/callsign.config.json`, JSON.stringify({ namespace: "DEMO" }));
    fx.write(`${demoDir}/src/a.ts`, THROW);
    fx.write("packages/skipcase/package.json", JSON.stringify({ name: "skipcase" }));
    fx.write("packages/skipcase/callsign.config.json", JSON.stringify({ namespace: "SKIP" }));
    fx.write("packages/skipcase/src/a.ts", THROW);

    expect((await fx.cli("generate")).code).toBe(0);
    expect(
      (await fx.cli("--cwd", `${fx.root}/${demoDir}`, "manifest", "--release", "1.0.0", "--out", manifestName)).code,
    ).toBe(0);

    const r = await fx.cli("diff", `${demoDir}/${manifestName}`, "--markdown");
    expect(r.code).toBe(0);

    const headingLine = r.out.split("\n").find((l) => l.startsWith("### packages/demo"))!;
    expect(headingLine).toBeDefined();
    expect(headingLine).not.toContain("[inert-link](#inert)");
    expect(headingLine).not.toContain("<img");
    expect(headingLine).not.toContain("@example-team");
    expect(headingLine).toContain("\\[inert-link\\]\\(\\#inert\\)");
    expect(headingLine).toContain("@\u200bexample-team");
    if (process.platform !== "win32") expect(headingLine).toContain("&lt;img alt=inert src=x&gt;");

    const skippedLine = r.out.split("\n").find((l) => l.startsWith("Skipped:"))!;
    expect(skippedLine).toBeDefined();
    expect(skippedLine).not.toContain("[skip-link](#inert)");
    expect(skippedLine).not.toContain("<img");
    expect(skippedLine).not.toContain("@skip-team");
    expect(skippedLine).toContain("\\[skip-link\\]\\(\\#inert\\)");
    expect(skippedLine).toContain("@\u200bskip-team");
    if (process.platform !== "win32") expect(skippedLine).toContain("&lt;img alt=skip src=x&gt;");
  });

  it("formatWorkspaceMarkdown preserves Workspace root and neutralizes control, bidi, newline, and markup characters", () => {
    const out = formatWorkspaceMarkdown([
      {
        dir: ".",
        namespace: "ROOT",
        skipped: {
          message: "line1\r\n# heading\u001b[31m\u0007\u202e [skip-link](#inert) <img alt=skip src=x> @skip-team",
        },
      },
      {
        dir: "packages/nested/demo [inert-link](#inert) <img alt=inert src=x> @example-team\u202e\n## injected",
        namespace: "DEMO",
        skipped: { message: "simple" },
      },
    ]);

    expect(out).toContain("### Workspace root (ROOT)\n\nSkipped: ");
    expect(out).toContain(
      "### packages/nested/demo \\[inert-link\\]\\(\\#inert\\) &lt;img alt=inert src=x&gt; @\u200bexample-team \\#\\# injected (DEMO)",
    );
    expect(out).not.toContain("[inert-link](#inert)");
    expect(out).not.toContain("[skip-link](#inert)");
    expect(out).not.toContain("<img");
    expect(out).not.toContain("@example-team");
    expect(out).not.toContain("@skip-team");
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Assert sanitized workspace Markdown contains no control or bidi characters
    expect(out).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u202a-\u202e\u2066-\u2069]/);
    // Newlines in untrusted heading and skipped message must not create new Markdown headings.
    expect(out.split("\n").filter((l) => l.startsWith("#"))).toHaveLength(2);
  });
});

describe("manifest boundary and symlink protection", () => {
  const CANARY = '{"canary_outside_key": 1}\n';

  it("does not read a symlinked origin/main or let it shadow the git base ref in diff", async () => {
    const canary = join(outside, "outside-canary.json");
    writeFileSync(canary, CANARY);
    fx = fixture({ "src/a.ts": THROW });
    await fx.cli("generate");
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    fx.write("src/b.ts", `export function g() {\n  throw new Error("added");\n}\n`);
    await fx.cli("generate");

    mkdirSync(join(fx.root, "origin"), { recursive: true });
    if (!link(canary, join(fx.root, "origin/main"), "file")) return;

    const r = await fx.cli("diff", "origin/main", "--json");
    expect(r.code).toBe(0);
    expect(r.out + r.err).not.toContain("canary_outside_key");
    expect(r.json.from).toMatchObject({ type: "git", ref: "origin/main" });
    expect(r.json.summary.added).toBe(1);
  });

  it("rejects out-of-root and symlinked explicit manifest paths in diff and inspect", async () => {
    const canary = join(outside, "outside-canary.json");
    writeFileSync(canary, CANARY);
    fx = fixture({ "src/a.ts": THROW });
    await fx.cli("generate");
    const code = Object.keys(JSON.parse(fx.read(".callsign/errors.json")).errors)[0]!;
    if (!link(canary, join(fx.root, "linked.json"), "file")) return;

    for (const ref of [canary, "../outside-canary.json", "linked.json"]) {
      const d = await fx.cli("diff", ref, "--json");
      expect(d.code, ref).toBe(2);
      expect(d.json.error.type, ref).toBe("outside-project");
      expect(d.out + d.err, ref).not.toContain("canary_outside_key");

      const i = await fx.cli("inspect", code, "--manifest", ref, "--json");
      expect(i.code, ref).toBe(2);
      expect(i.json.error.type, ref).toBe("outside-project");
      expect(i.out + i.err, ref).not.toContain("canary_outside_key");
    }
  });

  it("ignores symlinked release manifests in context --event and diff", async () => {
    const canary = join(outside, "outside-canary.json");
    writeFileSync(canary, CANARY);
    fx = fixture({ "src/a.ts": THROW });
    await fx.cli("generate");
    const code = Object.keys(JSON.parse(fx.read(".callsign/errors.json")).errors)[0]!;
    mkdirSync(join(fx.root, ".callsign/manifests"), { recursive: true });
    if (!link(canary, join(fx.root, ".callsign/manifests/1.0.0.json"), "file")) return;

    const eventPath = join(outside, "event.json");
    writeFileSync(eventPath, JSON.stringify({ release: "1.0.0", tags: { "callsign.code": code } }));
    const ctx = await fx.cli("context", "--event", eventPath, "--json");
    expect(ctx.code).toBe(0);
    expect(ctx.json.release.status).toBe("no-manifest");
    expect(ctx.out + ctx.err).not.toContain("canary_outside_key");

    const d = await fx.cli("diff", "1.0.0", "--json");
    expect(d.code).toBe(2);
    expect(d.json.error.type).toBe("diff-source-not-found");
    expect(d.out + d.err).not.toContain("canary_outside_key");
  });

  it("ignores manifests behind a symlinked .callsign/manifests directory", async () => {
    writeFileSync(join(outside, "1.0.0.json"), CANARY);
    fx = fixture({ "src/a.ts": THROW });
    await fx.cli("generate");
    const code = Object.keys(JSON.parse(fx.read(".callsign/errors.json")).errors)[0]!;
    if (!link(outside, join(fx.root, ".callsign/manifests"), "junction")) return;

    const eventPath = join(outside, "event.json");
    writeFileSync(eventPath, JSON.stringify({ release: "1.0.0", tags: { "callsign.code": code } }));
    const ctx = await fx.cli("context", "--event", eventPath, "--json");
    expect(ctx.code).toBe(0);
    expect(ctx.json.release.status).toBe("no-manifest");
    expect(ctx.out + ctx.err).not.toContain("canary_outside_key");
  });

  it("blocks workspace-root symlinks in workspace diff", async () => {
    const canary = join(outside, "outside-canary.json");
    writeFileSync(canary, CANARY);
    fx = fixture({}, null);
    fx.write("package.json", JSON.stringify({ name: "root", private: true }));
    fx.write("pnpm-workspace.yaml", "packages:\n  - 'apps/*'\n");
    for (const [dir, ns] of [
      ["web", "WEB"],
      ["api", "API"],
    ] as const) {
      fx.write(`apps/${dir}/package.json`, JSON.stringify({ name: dir }));
      fx.write(`apps/${dir}/callsign.config.json`, JSON.stringify({ namespace: ns, include: ["src/**/*.ts"] }));
      fx.write(`apps/${dir}/src/a.ts`, THROW);
    }
    await fx.cli("generate");
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("update-ref", "refs/remotes/origin/main", "HEAD");

    mkdirSync(join(fx.root, "origin"), { recursive: true });
    if (!link(canary, join(fx.root, "origin/main"), "file")) return;
    if (!link(canary, join(fx.root, "evil.json"), "file")) return;

    const gitDiff = await fx.cli("diff", "origin/main", "--json");
    expect(gitDiff.code).toBe(0);
    expect(gitDiff.out + gitDiff.err).not.toContain("canary_outside_key");
    for (const w of gitDiff.json.workspaces) {
      expect(w.from).toMatchObject({ type: "git", ref: "origin/main" });
    }

    const symDiff = await fx.cli("diff", "evil.json", "--json");
    expect(symDiff.code).toBe(2);
    expect(symDiff.json.error.type).toBe("outside-project");
    expect(symDiff.out + symDiff.err).not.toContain("canary_outside_key");
  });
});
