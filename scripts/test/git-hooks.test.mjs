import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { normalizeRepoPath, resolveCheckInvocation, runCheck, selectChecksForPaths } from "../hook-checks.mjs";
import { getStagedFiles, runPreCommit } from "../git-hooks/pre-commit.mjs";
import { setupGitHooks } from "../setup-git-hooks.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "callsign-hooks-test-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function initTempGitRepo(dir) {
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "--local", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "--local", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
}

describe("hook-checks path matching", () => {
  it("normalizes Windows separators, leading ./, and absolute paths", () => {
    assert.equal(normalizeRepoPath(".\\skills\\callsign\\SKILL.md"), "skills/callsign/SKILL.md");
    assert.equal(normalizeRepoPath("./docs/agents.md"), "docs/agents.md");
    assert.equal(
      normalizeRepoPath(join(REPO_ROOT, "packages", "cli", "src", "index.ts"), REPO_ROOT),
      "packages/cli/src/index.ts",
    );
    assert.equal(normalizeRepoPath(""), "");
  });

  it("returns no checks for unrelated docs or empty input", () => {
    assert.deepEqual(selectChecksForPaths([]), []);
    assert.deepEqual(selectChecksForPaths(["docs/development.md", "README.md"]), []);
  });

  it("selects check-workflows for .github/workflows/ and action.yml", () => {
    const idsFromWorkflow = selectChecksForPaths([".github/workflows/ci.yml"]).map((c) => c.id);
    assert.deepEqual(idsFromWorkflow, ["check-workflows"]);

    const idsFromAction = selectChecksForPaths(["action.yml"]).map((c) => c.id);
    assert.deepEqual(idsFromAction, ["check-workflows"]);
  });

  it("selects check-agent-docs for docs/agents.md and packages/cli/src/agents-snippet.ts", () => {
    assert.deepEqual(
      selectChecksForPaths(["docs/agents.md"]).map((c) => c.id),
      ["check-agent-docs"],
    );
    assert.deepEqual(
      selectChecksForPaths(["packages/cli/src/agents-snippet.ts"]).map((c) => c.id),
      ["check-agent-docs", "typecheck"],
    );
  });

  it("selects agent-docs, check-plugins, and pinned-release for skills/", () => {
    assert.deepEqual(
      selectChecksForPaths(["skills/callsign/SKILL.md"]).map((c) => c.id),
      ["check-agent-docs", "check-plugins", "pinned-release"],
    );
  });

  it("selects check-plugins and pinned-release for plugins/callsign/, package.json, packages/*/package.json, and runtimes/python/", () => {
    assert.deepEqual(
      selectChecksForPaths(["plugins/callsign/plugin.json"]).map((c) => c.id),
      ["check-plugins", "pinned-release"],
    );
    assert.deepEqual(
      selectChecksForPaths(["package.json"]).map((c) => c.id),
      ["check-plugins", "pinned-release"],
    );
    assert.deepEqual(
      selectChecksForPaths(["packages/cli/package.json"]).map((c) => c.id),
      ["check-plugins", "pinned-release", "typecheck"],
    );
    assert.deepEqual(
      selectChecksForPaths(["runtimes/python/pyproject.toml"]).map((c) => c.id),
      ["check-plugins", "pinned-release"],
    );
  });

  it("selects only typecheck for regular TypeScript files under packages/", () => {
    assert.deepEqual(
      selectChecksForPaths(["packages/runtime/src/index.ts"]).map((c) => c.id),
      ["typecheck"],
    );
  });

  it("deduplicates checks across multiple matching files", () => {
    const checks = selectChecksForPaths([
      ".github/workflows/ci.yml",
      "action.yml",
      "skills/callsign/SKILL.md",
      "plugins/callsign/skills/callsign/SKILL.md",
      "packages/cli/src/index.ts",
      "packages/runtime/src/index.ts",
    ]);
    assert.deepEqual(
      checks.map((c) => c.id),
      ["check-workflows", "check-agent-docs", "check-plugins", "pinned-release", "typecheck"],
    );
  });

  it("resolves cross-platform pnpm invocations for POSIX and Windows", () => {
    const typecheck = selectChecksForPaths(["packages/cli/src/index.ts"])[0];
    const posix = resolveCheckInvocation(typecheck, { platform: "linux" });
    assert.deepEqual(posix, { command: "pnpm", args: ["typecheck"] });

    const win = resolveCheckInvocation(typecheck, {
      platform: "win32",
      env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    });
    assert.deepEqual(win, {
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", "pnpm", "typecheck"],
    });
  });

  it("captures failing command output in runCheck", () => {
    const check = selectChecksForPaths(["action.yml"])[0];
    const result = runCheck(check, {
      root: REPO_ROOT,
      execFileSyncFn: () => {
        const err = new Error("Command failed");
        err.stdout = "";
        err.stderr = "workflow violation";
        throw err;
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.output, "workflow violation");
  });
});

describe("setup-git-hooks (prepare)", () => {
  it("skips cleanly in CI without invoking git", () => {
    let gitCalled = false;
    const res = setupGitHooks({
      root: REPO_ROOT,
      env: { CI: "true" },
      execFileSyncFn: () => {
        gitCalled = true;
      },
    });
    assert.deepEqual(res, { configured: false, reason: "ci" });
    assert.equal(gitCalled, false);
  });

  it("skips cleanly when .git is absent", () => {
    withTempDir((dir) => {
      let gitCalled = false;
      const res = setupGitHooks({
        root: dir,
        env: {},
        execFileSyncFn: () => {
          gitCalled = true;
        },
      });
      assert.deepEqual(res, { configured: false, reason: "no-git" });
      assert.equal(gitCalled, false);
    });
  });

  it("sets local core.hooksPath to .githooks and preserves executable bit on .githooks/pre-commit", () => {
    withTempDir((dir) => {
      initTempGitRepo(dir);
      mkdirSync(join(dir, ".githooks"), { recursive: true });
      const hookPath = join(dir, ".githooks", "pre-commit");
      writeFileSync(hookPath, "#!/usr/bin/env sh\nexit 0\n");
      if (process.platform !== "win32") {
        chmodSync(hookPath, 0o644);
      }

      const res = setupGitHooks({ root: dir, env: {} });
      assert.deepEqual(res, { configured: true, hooksPath: ".githooks" });

      const hooksPath = execFileSync("git", ["config", "--local", "--get", "core.hooksPath"], {
        cwd: dir,
        encoding: "utf8",
      }).trim();
      assert.equal(hooksPath, ".githooks");

      if (process.platform !== "win32") {
        const mode = statSync(hookPath).mode & 0o777;
        assert.equal(mode & 0o111, 0o111, ".githooks/pre-commit should be executable");
      }
    });
  });
});

describe("pre-commit hook runner", () => {
  it("reads staged files with git diff --cached --name-only --diff-filter=ACMR", () => {
    withTempDir((dir) => {
      initTempGitRepo(dir);
      mkdirSync(join(dir, "docs"), { recursive: true });
      writeFileSync(join(dir, "docs", "note.md"), "# note\n");
      execFileSync("git", ["add", "docs/note.md"], { cwd: dir });

      assert.deepEqual(getStagedFiles({ root: dir }), ["docs/note.md"]);
    });
  });

  it("exits 0 without running checks when only unrelated docs are staged", () => {
    let ranChecks = false;
    const code = runPreCommit({
      root: REPO_ROOT,
      execFileSyncFn: () => "docs/development.md\0",
      runChecksFn: () => {
        ranChecks = true;
        return [];
      },
    });
    assert.equal(code, 0);
    assert.equal(ranChecks, false);
  });

  it("exits 1 and prints failing command and output when a check fails", () => {
    let stderrText = "";
    const code = runPreCommit({
      root: REPO_ROOT,
      execFileSyncFn: () => "skills/callsign/SKILL.md\0",
      runChecksFn: (checks) =>
        checks.map((check) =>
          check.id === "check-plugins"
            ? { check, ok: false, output: "plugin drift detected" }
            : { check, ok: true, output: "" },
        ),
      stderr: {
        write(chunk) {
          stderrText += chunk;
        },
      },
    });
    assert.equal(code, 1);
    assert.match(stderrText, /\[pre-commit\] Failed: node scripts\/check-plugins\.mjs/);
    assert.match(stderrText, /plugin drift detected/);
  });
});

describe("claude post-edit-check hook", () => {
  it("exits 0 immediately for unrelated docs edits", () => {
    const out = execFileSync(process.execPath, [join(REPO_ROOT, "scripts/claude-hooks/post-edit-check.mjs")], {
      cwd: REPO_ROOT,
      input: JSON.stringify({ tool_input: { file_path: "docs/development.md" } }),
      encoding: "utf8",
    });
    assert.equal(out, "");
  });

  it("runs shared checks cleanly when a synced skills/ file is edited", () => {
    const out = execFileSync(process.execPath, [join(REPO_ROOT, "scripts/claude-hooks/post-edit-check.mjs")], {
      cwd: REPO_ROOT,
      input: JSON.stringify({ tool_input: { file_path: "skills/callsign/SKILL.md" } }),
      encoding: "utf8",
    });
    assert.equal(out, "");
  });
});
