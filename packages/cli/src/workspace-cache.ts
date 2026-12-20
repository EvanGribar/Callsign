import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Workspace } from "./workspaces.js";

export const workspaceCache = new AsyncLocalStorage<Map<string, Workspace | null>>();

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
 * Lightweight check for whether `dir` declares a package-manager workspace
 * (`pnpm-workspace.yaml` or `package.json#workspaces`), without importing
 * `tinyglobby` or scanning workspace packages.
 */
export function hasWorkspaceDeclaration(dir: string): boolean {
  const key = resolve(dir);
  const cache = workspaceCache.getStore();
  if (cache?.has(key)) return cache.get(key) !== null;
  if (existsSync(join(key, "pnpm-workspace.yaml"))) return true;
  const pkgPath = join(key, "package.json");
  if (!existsSync(pkgPath)) return false;
  try {
    const raw = JSON.parse(readFileSync(pkgPath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const ws = (raw as { workspaces?: unknown }).workspaces;
    const list = Array.isArray(ws) ? ws : ws && typeof ws === "object" ? (ws as { packages?: unknown }).packages : undefined;
    return Array.isArray(list);
  } catch {
    return false;
  }
}
