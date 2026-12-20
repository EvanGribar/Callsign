import { lstatSync, readlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { isWindowsDevicePath, normalizeWindowsPath } from "./platform.js";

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
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function errCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

/** Linux's limit on the links followed while resolving one path. */
const MAX_LINKS = 40;

/**
 * Where `p` really leads: every symbolic link on the way is followed, including one whose
 * target does not exist yet (`existsSync` and `realpathSync` cannot see through it, but a
 * write does). Parts that do not exist are kept as written. Null for a link loop.
 */
function realpathLoose(p: string): string | null {
  const windows = sep === "\\";
  const separators = windows ? /[\\/]/ : "/";
  if (windows) {
    if (isWindowsDevicePath(p)) return null;
    p = normalizeWindowsPath(p);
  }
  const abs = resolve(p);
  let real = parse(abs).root;
  const pending = abs.slice(real.length).split(separators);
  let links = 0;
  while (pending.length > 0) {
    const part = pending.shift()!;
    if (part === "" || part === ".") continue;
    if (part === "..") {
      real = dirname(real);
      continue;
    }
    const next = join(real, part);
    if (!isSymlink(next)) {
      real = next;
      continue;
    }
    if (++links > MAX_LINKS) return null;
    let target: string;
    try {
      target = readlinkSync(next);
    } catch (err) {
      const code = errCode(err);
      if (code === "ENOENT" || code === "ENOTDIR" || code === "EINVAL" || code === "ELOOP") {
        return null;
      }
      throw err;
    }
    // Windows collapses ".." in a link target as text; POSIX first follows the links before it.
    if (windows) {
      if (isWindowsDevicePath(target)) return null;
      target = resolve(real, normalizeWindowsPath(target));
    }
    if (isAbsolute(target)) {
      real = parse(target).root;
      target = target.slice(real.length);
    }
    pending.unshift(...target.split(separators));
  }
  return real;
}

/** True when `target` (absolute) is inside `root`, both lexically and after resolving symlinks. */
export function isInsideRoot(root: string, target: string): boolean {
  if (sep === "\\") {
    if (isWindowsDevicePath(root) || isWindowsDevicePath(target)) return false;
    root = normalizeWindowsPath(root);
    target = normalizeWindowsPath(target);
  }
  const absRoot = resolve(root);
  const abs = resolve(target);
  if (!within(absRoot, abs)) return false;
  const realRoot = realpathLoose(absRoot);
  const real = realpathLoose(abs);
  return realRoot !== null && real !== null && within(realRoot, real);
}

/**
 * `isInsideRoot` for many targets under one root (file discovery). The root's real path is
 * resolved once and so is each directory's, instead of walking every path component of the
 * root and of every file again. A target that is itself a symbolic link is always resolved in
 * full, so the answer is the same as `isInsideRoot(root, target)`.
 *
 * With `rejectSymlinks`, a target that is itself a symbolic link is rejected without resolving
 * it, the same as checking `isSymlink(target)` first, without a second `lstat` per target.
 */
export function insideRootChecker(
  root: string,
  options: { rejectSymlinks?: boolean } = {},
): (target: string) => boolean {
  const rejectSymlinks = options.rejectSymlinks === true;
  const windows = sep === "\\";
  if (windows && isWindowsDevicePath(root)) return () => false;
  const absRoot = resolve(windows ? normalizeWindowsPath(root) : root);
  const realRoot = realpathLoose(absRoot);
  const dirs = new Map<string, string | null>();
  const realDir = (dir: string): string | null => {
    let real = dirs.get(dir);
    if (real === undefined) {
      real = realpathLoose(dir);
      dirs.set(dir, real);
    }
    return real;
  };
  return (target) => {
    if (windows) {
      if (isWindowsDevicePath(target)) return false;
      target = normalizeWindowsPath(target);
    }
    const abs = resolve(target);
    if (!within(absRoot, abs)) return false;
    if (realRoot === null) return false;
    const dir = dirname(abs);
    let real: string | null;
    if (dir === abs) {
      if (rejectSymlinks && isSymlink(abs)) return false;
      real = realpathLoose(abs);
    } else if (isSymlink(abs)) {
      if (rejectSymlinks) return false;
      real = realpathLoose(abs);
    } else {
      const realParent = realDir(dir);
      real = realParent === null ? null : join(realParent, basename(abs));
    }
    return real !== null && within(realRoot, real);
  };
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
  } catch (err) {
    const code = errCode(err);
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw err;
  }
}
