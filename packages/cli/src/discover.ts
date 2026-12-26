import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import ignore, { type Ignore } from "ignore";
import { globSync } from "tinyglobby";
import { insideRootChecker } from "./boundary.js";
import { CONFIG_FILE, type LoadedConfig } from "./config.js";
import { toPosix } from "./util.js";

/** The release installer. People download it into the project they set up, but it is not project code. */
export const INSTALLER_NAME = "callsign-install.mjs";

/**
 * Whether to leave a file alone because it is the release installer. 1.0.0 and older gave the installer
 * codes; a copy that has them stays scanned, so upgrading doesn't make a passing `check` fail.
 */
function isUntouchedInstaller(root: string, file: string): boolean {
  if (posix.basename(file) !== INSTALLER_NAME) return false;
  try {
    return !/"[A-Z][A-Z0-9]{1,9}-[0-9A-F]{8}"/.test(readFileSync(join(root, file), "utf8"));
  } catch {
    return false;
  }
}

export interface DiscoveryResult {
  files: string[];
  nested: string[];
}

export async function discoverFiles(loaded: LoadedConfig): Promise<string[]> {
  return discoverProjectFilesSync(loaded).files;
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

export function discoverProjectFilesSync(loaded: LoadedConfig): DiscoveryResult {
  const patterns = [...loaded.config.include, `**/${CONFIG_FILE}`];
  if (loaded.config.gitignore) patterns.push("**/.gitignore");
  const raw = globSync(patterns, {
    cwd: loaded.root,
    ignore: ["**/.git/**", ...loaded.exclude],
    onlyFiles: true,
    dot: false,
    expandDirectories: false,
    followSymbolicLinks: false,
  });

  const configSuffix = `/${CONFIG_FILE}`;
  const nestedDirs: string[] = [];
  const ignoreFiles: string[] = [];
  const candidates: string[] = [];
  for (const entry of raw) {
    const f = toPosix(entry);
    if (f === CONFIG_FILE) continue;
    if (f.endsWith(configSuffix)) {
      nestedDirs.push(f.slice(0, -configSuffix.length));
    } else if (loaded.config.gitignore && (f === ".gitignore" || f.endsWith("/.gitignore"))) {
      ignoreFiles.push(f);
    } else {
      candidates.push(f);
    }
  }
  nestedDirs.sort();
  const nestedPrefixes = nestedDirs.map((d) => `${d}/`);

  // Never read or rewrite anything outside the project, or reached through a symlink
  // (a symlink can point outside the root, or alias a file that is already scanned).
  const insideRoot = insideRootChecker(loaded.root, { rejectSymlinks: true });
  const normalized = candidates.filter((f) => {
    const abs = join(loaded.root, f);
    return insideRoot(abs) && !nestedPrefixes.some((d) => f.startsWith(d)) && !isUntouchedInstaller(loaded.root, f);
  });
  const projectIgnoreFiles = nestedPrefixes.length
    ? ignoreFiles.filter((f) => !nestedPrefixes.some((d) => f.startsWith(d)))
    : ignoreFiles;
  const filtered = loaded.config.gitignore
    ? applyGitignore(loaded, normalized, projectIgnoreFiles, insideRoot)
    : normalized;
  return { files: filtered.sort(), nested: nestedDirs };
}

interface IgnoreScope {
  /** Directory of the ignore file, relative to root, with trailing slash ("" for root). */
  dir: string;
  matcher: Ignore;
  /** Path from the ignore file's directory to the project root, with trailing slash ("" when it is inside the project). */
  base?: string;
}

/** The nearest directory at or above `root` that holds a `.git`, or null outside a repository. */
function findRepoRoot(root: string): string | null {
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
function applyGitignore(
  loaded: LoadedConfig,
  files: string[],
  ignoreFiles: string[],
  insideRoot: (target: string) => boolean,
): string[] {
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
  else if (insideRoot(join(loaded.root, ".git/info/exclude"))) addIgnoreFile(join(loaded.root, ".git/info/exclude"), { dir: "" });
  for (const d of above) addIgnoreFile(join(d, ".gitignore"), { dir: "", base: baseFrom(d) });
  for (const f of ignoreFiles) {
    const dir = f.slice(0, f.length - ".gitignore".length);
    const path = join(loaded.root, f);
    if (!insideRoot(path)) continue;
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
