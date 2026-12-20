// Shared path-to-check mapping and cross-platform check runner used by both
// .githooks/pre-commit (scripts/git-hooks/pre-commit.mjs) and
// scripts/claude-hooks/post-edit-check.mjs.
import { execFileSync } from "node:child_process";
import { join, relative, resolve } from "node:path";

const DEFAULT_ROOT = resolve(import.meta.dirname, "..");

const CHECK_DEFINITIONS = [
  {
    id: "check-workflows",
    label: "node scripts/check-workflows.mjs",
    kind: "node",
    script: "scripts/check-workflows.mjs",
    matches: (rel) => rel.startsWith(".github/workflows/") || rel === "action.yml",
  },
  {
    id: "check-agent-docs",
    label: "node scripts/check-agent-docs.mjs",
    kind: "node",
    script: "scripts/check-agent-docs.mjs",
    matches: (rel) =>
      rel === "docs/agents.md" ||
      rel === "packages/cli/src/agents-snippet.ts" ||
      rel.startsWith("skills/"),
  },
  {
    id: "check-plugins",
    label: "node scripts/check-plugins.mjs",
    kind: "node",
    script: "scripts/check-plugins.mjs",
    matches: matchesPluginOrReleasePath,
  },
  {
    id: "pinned-release",
    label: "node scripts/pinned-release.mjs",
    kind: "node",
    script: "scripts/pinned-release.mjs",
    matches: matchesPluginOrReleasePath,
  },
  {
    id: "typecheck",
    label: "pnpm typecheck",
    kind: "pnpm",
    args: ["typecheck"],
    matches: (rel) => rel.startsWith("packages/"),
  },
];

function matchesPluginOrReleasePath(rel) {
  return (
    rel.startsWith("skills/") ||
    rel.startsWith("plugins/callsign/") ||
    rel === "package.json" ||
    /^packages\/[^/]+\/package\.json$/.test(rel) ||
    rel.startsWith("runtimes/python/")
  );
}

/**
 * Normalize a repository path (relative or absolute, POSIX or Windows) into a
 * forward-slash repo-relative path without a leading `./`.
 */
export function normalizeRepoPath(filePath, root) {
  if (!filePath || typeof filePath !== "string") return "";
  const slashNormalized = filePath.replace(/\\/g, "/");
  if (root) {
    const rel = relative(root, resolve(root, slashNormalized)).replace(/\\/g, "/");
    return rel.replace(/^(?:\.\/)+/, "");
  }
  return slashNormalized.replace(/^(?:\.\/)+/, "");
}

/**
 * Select the deduplicated, deterministically ordered checks required for a
 * collection of changed or staged paths.
 */
export function selectChecksForPaths(paths, { root } = {}) {
  const normalized = [];
  for (const p of paths ?? []) {
    const rel = normalizeRepoPath(p, root);
    if (rel && !rel.startsWith("../") && rel !== "..") {
      normalized.push(rel);
    }
  }
  if (normalized.length === 0) return [];

  const selected = [];
  for (const def of CHECK_DEFINITIONS) {
    if (normalized.some((rel) => def.matches(rel))) {
      selected.push({
        id: def.id,
        label: def.label,
        kind: def.kind,
        ...(def.script ? { script: def.script } : {}),
        ...(def.args ? { args: [...def.args] } : {}),
      });
    }
  }
  return selected;
}

/**
 * Build the cross-platform executable and arguments for a check descriptor.
 */
export function resolveCheckInvocation(check, { root = DEFAULT_ROOT, platform = process.platform, env = process.env } = {}) {
  if (check.kind === "node") {
    return {
      command: process.execPath,
      args: [join(root, check.script)],
    };
  }
  if (check.kind === "pnpm") {
    if (platform === "win32") {
      return {
        command: env?.ComSpec || "cmd.exe",
        args: ["/d", "/s", "/c", "pnpm", ...(check.args ?? [])],
      };
    }
    return {
      command: "pnpm",
      args: [...(check.args ?? [])],
    };
  }
  throw new Error(`Unsupported check kind: ${check.kind}`);
}

/**
 * Execute a single check in strict mode, capturing stdout and stderr.
 */
export function runCheck(
  check,
  {
    root = DEFAULT_ROOT,
    execFileSyncFn = execFileSync,
    platform = process.platform,
    env = process.env,
  } = {},
) {
  const { command, args } = resolveCheckInvocation(check, { root, platform, env });
  try {
    const stdout = execFileSyncFn(command, args, {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
    return {
      check,
      ok: true,
      output: (stdout ?? "").toString().trim(),
    };
  } catch (err) {
    const combined = `${err?.stdout?.toString() ?? ""}${err?.stderr?.toString() ?? ""}`.trim();
    const output = combined || (err instanceof Error ? err.message : String(err));
    return {
      check,
      ok: false,
      output,
    };
  }
}

/**
 * Execute all selected checks and return aggregated results.
 */
export function runChecks(checks, options = {}) {
  return checks.map((check) => runCheck(check, options));
}
