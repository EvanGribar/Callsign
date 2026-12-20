import { relative, resolve } from "node:path";
import { BoundaryError, isInsideRoot } from "./boundary.js";
import { ConfigError } from "./config.js";
import { normalizeRelPosix } from "./util.js";

/**
 * Resolve positional file or directory paths relative to `root` (accepting both
 * project-relative paths and absolute paths inside `root`, as passed by lint-staged).
 * Rejects empty paths with ConfigError and paths outside `root` with BoundaryError.
 * Returns sorted, deduplicated root-relative POSIX paths ("" represents the root itself).
 */
export function resolveTargetPaths(root: string, rawPaths: readonly string[]): string[] {
  const absRoot = resolve(root);
  const resolved = new Set<string>();
  for (const raw of rawPaths) {
    if (raw.trim() === "") {
      throw new ConfigError("Path argument must not be empty");
    }
    const abs = resolve(absRoot, raw);
    if (!isInsideRoot(absRoot, abs)) {
      throw new BoundaryError(`Path resolves outside the project root: ${raw}`);
    }
    const rel = relative(absRoot, abs);
    resolved.add(rel === "" ? "" : normalizeRelPosix(rel));
  }
  return [...resolved].sort();
}

/**
 * True when `file` (a project-relative POSIX path) matches any target path
 * (exact file match, or inside a targeted directory).
 */
export function matchesTargetPaths(file: string, targets: readonly string[]): boolean {
  const normalized = normalizeRelPosix(file);
  for (const target of targets) {
    if (target === "" || normalized === target || normalized.startsWith(`${target}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * Validate positional paths against `workspaceRoot` and route each path to its
 * owning workspace project(s). Paths inside a nested project route to the most
 * specific project; paths naming a parent directory of projects route `""` to each
 * contained project; paths outside any Callsign project (e.g. root README.md) are
 * ignored after boundary validation.
 */
export function routeWorkspacePaths(
  workspaceRoot: string,
  projects: readonly { root: string }[],
  rawPaths: readonly string[],
): Map<string, string[]> {
  const absWorkspace = resolve(workspaceRoot);
  const byProject = new Map<string, Set<string>>();
  for (const p of projects) byProject.set(p.root, new Set());

  for (const raw of rawPaths) {
    if (raw.trim() === "") {
      throw new ConfigError("Path argument must not be empty");
    }
    const abs = resolve(absWorkspace, raw);
    if (!isInsideRoot(absWorkspace, abs)) {
      throw new BoundaryError(`Path resolves outside the workspace root: ${raw}`);
    }

    // 1. Projects whose root contains `abs`: route to the most specific (deepest) project.
    const owners = projects.filter((p) => isInsideRoot(p.root, abs));
    if (owners.length > 0) {
      let best = owners[0]!;
      for (const candidate of owners.slice(1)) {
        if (resolve(candidate.root).length > resolve(best.root).length) best = candidate;
      }
      const rel = relative(resolve(best.root), abs);
      byProject.get(best.root)!.add(rel === "" ? "" : normalizeRelPosix(rel));
    }

    // 2. Projects strictly inside `abs` (e.g. user passed `apps` or `.`): target the whole project.
    for (const p of projects) {
      const absProject = resolve(p.root);
      if (absProject !== abs && isInsideRoot(abs, absProject)) {
        byProject.get(p.root)!.add("");
      }
    }
  }

  const out = new Map<string, string[]>();
  for (const [projectRoot, set] of byProject) {
    out.set(projectRoot, [...set].sort());
  }
  return out;
}
