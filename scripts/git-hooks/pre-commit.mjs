#!/usr/bin/env node
// Cross-platform Git pre-commit hook runner.
// Inspects staged files via `git diff --cached --name-only --diff-filter=ACMR`
// and runs only the matching deterministic repository checks.
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runChecks, selectChecksForPaths } from "../hook-checks.mjs";

const DEFAULT_ROOT = resolve(import.meta.dirname, "../..");

export function getStagedFiles({ root = DEFAULT_ROOT, execFileSyncFn = execFileSync } = {}) {
  const output = execFileSyncFn(
    "git",
    ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"],
    {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    },
  );
  return output
    .split("\0")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function runPreCommit({
  root = DEFAULT_ROOT,
  execFileSyncFn = execFileSync,
  runChecksFn = runChecks,
  stderr = process.stderr,
} = {}) {
  let stagedFiles;
  try {
    stagedFiles = getStagedFiles({ root, execFileSyncFn });
  } catch (err) {
    const msg = err?.stderr?.toString().trim() || (err instanceof Error ? err.message : String(err));
    stderr.write(`[pre-commit] Failed to inspect staged files: ${msg}\n`);
    return 1;
  }

  const checks = selectChecksForPaths(stagedFiles);
  if (checks.length === 0) return 0;

  const results = runChecksFn(checks, { root, execFileSyncFn });
  const failures = results.filter((r) => !r.ok);

  if (failures.length > 0) {
    for (const failure of failures) {
      stderr.write(`[pre-commit] Failed: ${failure.check.label}\n`);
      if (failure.output) {
        stderr.write(`${failure.output}\n`);
      }
    }
    return 1;
  }

  return 0;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exit(runPreCommit());
}
