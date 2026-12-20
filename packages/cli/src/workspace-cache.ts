import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Workspace } from "./workspaces.js";

export const workspaceCache = new AsyncLocalStorage<Map<string, Workspace | null>>();

let workspaceRootFinder: ((dir: string) => string | null) | undefined;

/** Register the full workspace finder (with glob membership verification) once `workspaces.ts` loads. */
export function registerWorkspaceRootFinder(fn: (dir: string) => string | null): void {
  workspaceRootFinder = fn;
}

/**
 * Find the nearest ancestor workspace root for `dir` without eagerly importing
 * `workspaces.ts` or `tinyglobby`. Uses the registered `findWorkspace` when
 * `workspaces.ts` has already been loaded, and falls back to checking workspace
 * declarations upward up to the `.git` boundary.
 */
export function findWorkspaceRoot(dir: string): string | null {
  if (workspaceRootFinder) return workspaceRootFinder(dir);
  const start = resolve(dir);
  for (let current = start; ; ) {
    if (hasWorkspaceDeclaration(current)) return current;
    if (existsSync(join(current, ".git"))) return null;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Run `fn` with a per-invocation workspace cache. Reuses the active scope if
 * one is already running in the current async context.
 */
export function withWorkspaceCache<T>(fn: () => T): T {
  if (workspaceCache.getStore()) return fn();
  return workspaceCache.run(new Map(), fn);
}

/** Forget cached workspaces in the active invocation scope, if any. */
export function clearWorkspaceCache(): void {
  workspaceCache.getStore()?.clear();
}

/**
 * Lightweight check for whether `dir` declares a package-manager or monorepo
 * workspace (`pnpm-workspace.yaml`, `package.json#workspaces`, `lerna.json`,
 * `rush.json`, or `nx.json`), without importing `tinyglobby` or scanning
 * workspace packages.
 */
export function hasWorkspaceDeclaration(dir: string): boolean {
  const key = resolve(dir);
  const cache = workspaceCache.getStore();
  if (cache?.has(key)) return cache.get(key) !== null;
  if (
    existsSync(join(key, "pnpm-workspace.yaml")) ||
    existsSync(join(key, "lerna.json")) ||
    existsSync(join(key, "rush.json")) ||
    existsSync(join(key, "nx.json"))
  ) {
    return true;
  }
  const pkgPath = join(key, "package.json");
  if (!existsSync(pkgPath)) return false;
  try {
    const raw = JSON.parse(readFileSync(pkgPath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const ws = (raw as { workspaces?: unknown }).workspaces;
    const list = Array.isArray(ws)
      ? ws
      : ws && typeof ws === "object"
        ? (ws as { packages?: unknown }).packages
        : undefined;
    return Array.isArray(list);
  } catch {
    return false;
  }
}
