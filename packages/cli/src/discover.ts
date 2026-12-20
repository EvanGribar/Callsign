import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ignore, { type Ignore } from "ignore";
import { globSync } from "tinyglobby";
import { insideRootChecker, isInsideRoot } from "./boundary.js";
import { CONFIG_FILE, type LoadedConfig } from "./config.js";
import { toPosix } from "./util.js";

export async function discoverFiles(loaded: LoadedConfig): Promise<string[]> {
  return discoverFilesSync(loaded);
}

/**
 * Directories below the root that have their own callsign.config.json: separate
 * projects (e.g. workspace packages), whose files this project leaves alone.
 */
export function nestedProjects(loaded: LoadedConfig): string[] {
  return globSync([`**/${CONFIG_FILE}`], {
    cwd: loaded.root,
    ignore: ["**/.git/**", "**/node_modules/**"],
    onlyFiles: true,
    dot: false,
    expandDirectories: false,
    followSymbolicLinks: false,
  })
    .map(toPosix)
    .filter((f) => f !== CONFIG_FILE)
    .map((f) => f.slice(0, -CONFIG_FILE.length - 1))
    .sort();
}

export function discoverFilesSync(loaded: LoadedConfig): string[] {
  const nested = nestedProjects(loaded).map((d) => `${d}/`);
  const files = globSync(loaded.config.include, {
    cwd: loaded.root,
    ignore: ["**/.git/**", ...loaded.exclude],
    onlyFiles: true,
    dot: false,
    expandDirectories: false,
    followSymbolicLinks: false,
  });
  // Never read or rewrite anything outside the project, or reached through a symlink
  // (a symlink can point outside the root, or alias a file that is already scanned).
  const insideRoot = insideRootChecker(loaded.root, { rejectSymlinks: true });
  const normalized = files
    .map(toPosix)
    .filter((f) => {
      const abs = join(loaded.root, f);
      return insideRoot(abs) && !nested.some((d) => f.startsWith(d));
    });
  const filtered = loaded.config.gitignore ? applyGitignore(loaded, normalized) : normalized;
  return filtered.sort();
}

interface IgnoreScope {
  /** Directory of the ignore file, relative to root, with trailing slash ("" for root). */
  dir: string;
  matcher: Ignore;
  /** Path from the ignore file's directory to the project root, with trailing slash ("" when it is inside the project). */
  base?: string;
}

/** The nearest directory at or above `root` that holds a `.git`, or null outside a repository. */
export function findRepoRoot(root: string): string | null {
  for (let current = resolve(root); ; ) {
    if (existsSync(join(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Filter out files matched by .gitignore files (root and nested) and
 * .git/info/exclude, following git's rules: patterns are relative to the
 * directory of the file that declares them, deeper files take precedence, and
 * negations (`!pattern`) re-include files.
 */
export function applyGitignore(loaded: LoadedConfig, files: string[]): string[] {
  const ignoreFiles = globSync(["**/.gitignore"], {
    cwd: loaded.root,
    ignore: ["**/.git/**", "**/node_modules/**"],
    dot: true,
    onlyFiles: true,
    expandDirectories: false,
    followSymbolicLinks: false,
  });
  const scopes: IgnoreScope[] = [];
  // When the project sits inside a larger repository (a package of a monorepo), git also applies the
  // ignore files of every directory above it, up to the repository root, and the repository's exclude file.
  const rootAbs = resolve(loaded.root);
  const repoRoot = findRepoRoot(rootAbs);
  const above: string[] = [];
  if (repoRoot) {
    for (let d = dirname(rootAbs); !relative(repoRoot, d).startsWith(".."); d = dirname(d)) {
      above.unshift(d);
      if (d === repoRoot) break;
    }
  }
  const addIgnoreFile = (path: string, scope: Omit<IgnoreScope, "matcher">) => {
    try {
      if (existsSync(path)) scopes.push({ ...scope, matcher: ignore().add(readFileSync(path, "utf8")) });
    } catch {
      // Unreadable ignore file: fall back to not ignoring by it.
    }
  };
  const baseFrom = (d: string) => `${toPosix(relative(d, rootAbs))}/`;
  if (repoRoot && repoRoot !== rootAbs) addIgnoreFile(join(repoRoot, ".git/info/exclude"), { dir: "", base: baseFrom(repoRoot) });
  else if (isInsideRoot(loaded.root, join(loaded.root, ".git/info/exclude"))) addIgnoreFile(join(loaded.root, ".git/info/exclude"), { dir: "" });
  for (const d of above) addIgnoreFile(join(d, ".gitignore"), { dir: "", base: baseFrom(d) });
  for (const f of ignoreFiles.map(toPosix)) {
    const dir = f.slice(0, f.length - ".gitignore".length);
    const path = join(loaded.root, f);
    if (!isInsideRoot(loaded.root, path)) continue;
    addIgnoreFile(path, { dir });
  }
  scopes.sort((a, b) => a.dir.split("/").length - b.dir.split("/").length || a.dir.localeCompare(b.dir));
  if (scopes.length === 0) return files;

  return files.filter((file) => {
    let ignored = false;
    for (const scope of scopes) {
      if (!file.startsWith(scope.dir)) continue;
      const result = scope.matcher.test((scope.base ?? "") + file.slice(scope.dir.length));
      if (result.ignored) ignored = true;
      else if (result.unignored) ignored = false;
    }
    return !ignored;
  });
}
