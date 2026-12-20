import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { insideRootChecker, isInsideRoot, isSymlink } from "../src/boundary.js";
import { changedFiles, changedFilesFor } from "../src/changed.js";
import { codeOnly } from "../src/wiring.js";

const dirs: string[] = [];
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd, stdio: ["ignore", "pipe", "pipe"] },
  ).toString();
}

describe("insideRootChecker", () => {
  it("answers exactly like isInsideRoot, including for symlinked directories that leave the project", () => {
    const root = tmp("callsign-perf-root-");
    const outside = tmp("callsign-perf-out-");
    mkdirSync(join(root, "src/deep"), { recursive: true });
    writeFileSync(join(root, "src/a.ts"), "");
    writeFileSync(join(root, "src/deep/b.ts"), "");
    writeFileSync(join(outside, "c.ts"), "");
    let linked = true;
    let insideLinked = true;
    try {
      symlinkSync(outside, join(root, "src/escape"), "junction");
    } catch {
      linked = false;
    }
    try {
      symlinkSync(join(root, "src/deep"), join(root, "src/inside"), "junction");
    } catch {
      insideLinked = false;
    }
    const check = insideRootChecker(root);
    const rejectSymlinks = insideRootChecker(root, { rejectSymlinks: true });
    const targets = [
      join(root, "src/a.ts"),
      join(root, "src/deep/b.ts"),
      join(root, "src/missing/new.ts"),
      join(outside, "c.ts"),
      join(root, "..", "elsewhere.ts"),
      ...(linked ? [join(root, "src/escape/c.ts"), join(root, "src/escape")] : []),
      ...(insideLinked ? [join(root, "src/inside"), join(root, "src/inside/b.ts")] : []),
    ];
    for (const t of targets) expect(check(t), t).toBe(isInsideRoot(root, t));
    for (const t of targets) expect(rejectSymlinks(t), t).toBe(!isSymlink(t) && isInsideRoot(root, t));
    expect(check(join(root, "src/a.ts"))).toBe(true);
    expect(check(join(outside, "c.ts"))).toBe(false);
    if (linked) expect(check(join(root, "src/escape/c.ts"))).toBe(false);
    if (insideLinked) {
      // A link whose target is inside the root passes the normal check but is rejected as a link.
      expect(check(join(root, "src/inside"))).toBe(true);
      expect(rejectSymlinks(join(root, "src/inside"))).toBe(false);
      expect(rejectSymlinks(join(root, "src/inside/b.ts"))).toBe(true);
    }
  });
});

describe("changedFilesFor", () => {
  function monorepo(): string {
    const root = tmp("callsign-perf-git-");
    for (const p of ["a", "b", "c"]) {
      mkdirSync(join(root, "packages", p, "src"), { recursive: true });
      writeFileSync(join(root, "packages", p, "src/x.ts"), "export const x = 1;\n");
    }
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    writeFileSync(join(root, "packages/a/src/x.ts"), "export const x = 2;\n");
    writeFileSync(join(root, "packages/b/src/new.ts"), "export const y = 1;\n");
    writeFileSync(join(root, "top.ts"), "");
    return root;
  }

  it("gives each package the same answer as asking git for it alone", () => {
    const root = monorepo();
    const roots = ["a", "b", "c"].map((p) => join(root, "packages", p));
    const batched = changedFilesFor(roots);
    for (const r of roots) expect(batched.get(r)).toEqual(changedFiles(r));
    expect(batched.get(roots[0]!)).toEqual({ ok: true, base: "HEAD", files: ["src/x.ts"] });
    expect(batched.get(roots[1]!)).toEqual({ ok: true, base: "HEAD", files: ["src/new.ts"] });
    expect(batched.get(roots[2]!)).toEqual({ ok: true, base: "HEAD", files: [] });
    // The workspace root sees every package's files, with their directory.
    expect(changedFilesFor([root]).get(root)).toEqual({
      ok: true,
      base: "HEAD",
      files: ["packages/a/src/x.ts", "packages/b/src/new.ts", "top.ts"],
    });
  });

  it("reports a missing revision and a non-repository per package", () => {
    const root = monorepo();
    const pkg = join(root, "packages/a");
    expect(changedFilesFor([pkg], "nope").get(pkg)).toEqual({
      ok: false,
      base: "nope",
      reason: "git revision nope was not found",
    });
    expect(changedFilesFor([pkg], "--bad").get(pkg)).toMatchObject({ ok: false });
    const plain = tmp("callsign-perf-plain-");
    expect(changedFilesFor([plain]).get(plain)).toMatchObject({
      ok: false,
      reason: "not a git repository (or git is not installed)",
    });
  });

  it("uses the merge base when a base is given", () => {
    const root = monorepo();
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "work");
    const pkg = join(root, "packages/a");
    expect(changedFilesFor([pkg]).get(pkg)).toEqual({ ok: true, base: "HEAD", files: [] });
    expect(changedFilesFor([pkg], "HEAD~1").get(pkg)).toEqual({ ok: true, base: "HEAD~1", files: ["src/x.ts"] });
  });
});

describe("codeOnly", () => {
  it("scans a 4,000-line string-heavy file in linear time", () => {
    const lines = [`import { sentryIntegration } from "@callsign/runtime/observability";`];
    for (let i = 0; i < 4000; i++) {
      lines.push(`export const msg_${i} = "error message ${i} with \\"quotes\\" and text";`);
    }
    const source = lines.join("\n");
    const t0 = performance.now();
    const stripped = codeOnly(source);
    const elapsedMs = performance.now() - t0;
    expect(stripped).toContain(`from "@callsign/runtime/observability"`);
    expect(stripped).not.toContain("error message 3999");
    expect(elapsedMs).toBeLessThan(250);
  });
});
