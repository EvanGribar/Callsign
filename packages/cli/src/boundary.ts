import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";

/**
 * Project-boundary protection. Callsign only reads and writes files inside the
 * project root, after resolving symbolic links, so a crafted config, registry
 * entry or symlink can never make it touch files elsewhere.
 */
export class BoundaryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BoundaryError";
  }
}

function within(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Realpath of `p`, or of its nearest existing ancestor joined with the rest. */
function realpathLoose(p: string): string {
  let current = resolve(p);
  const rest: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    rest.unshift(current.slice(parent.length).replace(/^[\\/]/, ""));
    current = parent;
  }
  let real: string;
  try {
    real = realpathSync(current);
  } catch {
    real = current;
  }
  return rest.length ? resolve(real, ...rest) : real;
}

/** True when `target` (absolute) is inside `root`, both lexically and after resolving symlinks. */
export function isInsideRoot(root: string, target: string): boolean {
  const absRoot = resolve(root);
  const abs = resolve(target);
  if (!within(absRoot, abs)) return false;
  return within(realpathLoose(absRoot), realpathLoose(abs));
}

/**
 * Resolve a project-relative path (from config, the registry or a CLI flag)
 * and guarantee it stays inside the project root. Throws BoundaryError otherwise.
 */
export function resolveInside(root: string, path: string, what: string): string {
  if (isAbsolute(path)) {
    throw new BoundaryError(`${what} must be a path relative to the project root, got ${path}`);
  }
  const abs = resolve(root, path);
  if (!isInsideRoot(root, abs)) {
    throw new BoundaryError(`${what} resolves outside the project root: ${path}`);
  }
  return abs;
}

/** True for paths that are themselves symbolic links. */
export function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}
