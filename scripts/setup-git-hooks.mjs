#!/usr/bin/env node
// Configures repository-local Git hooks (`core.hooksPath = .githooks`).
// Invoked automatically via `pnpm install` (`prepare` script) or manually via `pnpm prepare`.
// Exits cleanly in CI or outside a Git checkout (e.g., source tarballs without `.git`).
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = resolve(import.meta.dirname, "..");

function isCI(env) {
  const val = env?.CI;
  if (!val) return false;
  const normalized = String(val).trim().toLowerCase();
  return normalized !== "" && normalized !== "false" && normalized !== "0";
}

export function setupGitHooks({
  root = DEFAULT_ROOT,
  env = process.env,
  existsSyncFn = existsSync,
  chmodSyncFn = chmodSync,
  execFileSyncFn = execFileSync,
  platform = process.platform,
} = {}) {
  if (isCI(env)) {
    return { configured: false, reason: "ci" };
  }

  if (!existsSyncFn(join(root, ".git"))) {
    return { configured: false, reason: "no-git" };
  }

  try {
    execFileSyncFn("git", ["config", "--local", "core.hooksPath", ".githooks"], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { configured: false, reason: "no-git-cli" };
    }
    throw err;
  }

  const preCommitHook = join(root, ".githooks", "pre-commit");
  if (platform !== "win32" && existsSyncFn(preCommitHook)) {
    chmodSyncFn(preCommitHook, 0o755);
  }

  return { configured: true, hooksPath: ".githooks" };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  setupGitHooks();
}
