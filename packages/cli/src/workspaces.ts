/**
 * Monorepo support: package manager workspaces (pnpm, npm, Yarn, Bun).
 *
 * A Callsign project is a directory with its own callsign.config.json: its own
 * namespace, registry and baseline. In a monorepo, each app or package that
 * should get its own codes has its own config, and running Callsign at the
 * workspace root runs every one of them (see `listProjects`). A single config at
 * the root (one namespace and registry for the whole repository) still works as
 * a plain project.
 *
 * Workspace packages import each other by package name (`@acme/errors`). Those
 * imports are followed like relative ones: to a file of the same project when
 * the package is inside it, or else into the other package's source, read but
 * never written (see `WorkspaceModules`).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { globSync } from "tinyglobby";
import { stripJsonComments } from "./aliases.js";
import { isInsideRoot, isSymlink } from "./boundary.js";
import { CONFIG_FILE } from "./config.js";
import { toPosix } from "./util.js";

export interface WorkspacePackage {
  /** Directory relative to the workspace root, with forward slashes ("." for the root). */
  dir: string;
  /** `name` from its package.json, or null. */
  name: string | null;
  /** Whether it has its own callsign.config.json. */
  hasConfig: boolean;
}

export interface Workspace {
  /** Absolute path of the workspace root. */
  root: string;
  /** Where the workspace patterns came from. */
  source: "pnpm-workspace.yaml" | "package.json" | "lerna.json" | "nx.json" | "rush.json";
  packages: WorkspacePackage[];
}

interface PackageJson {
  name?: unknown;
  workspaces?: unknown;
  exports?: unknown;
  imports?: unknown;
  source?: unknown;
  module?: unknown;
  main?: unknown;
  types?: unknown;
  typings?: unknown;
}

function readJson(path: string, jsonc = false): Record<string, unknown> | null {
  try {
    const raw = readFileSync(path, "utf8");
    const v = JSON.parse(jsonc ? stripJsonComments(raw) : raw) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The `packages:` list of a pnpm-workspace.yaml (a small subset of YAML: a block list or a flow list). */
export function parsePnpmWorkspace(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^packages\s*:/.test(l));
  if (start < 0) return [];
  const unquote = (s: string) => s.trim().replace(/\s+#.*$/, "").replace(/^(['"])(.*)\1$/, "$2").trim();
  const stripComment = (l: string) => l.replace(/^\s*#.*$/, "").replace(/\s+#.*$/, "");
  const inline = stripComment(lines[start]!.replace(/^packages\s*:/, "")).trim();
  if (inline.startsWith("[")) {
    // A flow list may continue over the following lines until its closing bracket.
    let flow = inline;
    for (let i = start + 1; i < lines.length && !flow.includes("]"); i++) flow += ` ${stripComment(lines[i]!)}`;
    return flow.replace(/^\[|\].*$/g, "").split(",").map(unquote).filter(Boolean);
  }
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue; // blank lines and comments, at any indentation
    if (/^\S/.test(line) && !/^-(\s|$)/.test(line)) break; // the next top-level key (a list may sit at column 0)
    const m = /^\s*-\s*(.+)$/.exec(line);
    if (m) out.push(unquote(m[1]!));
  }
  return out.filter(Boolean);
}

/** Workspace patterns declared in `dir`, or null when it is not a workspace root. */
function patternsIn(dir: string): { patterns: string[]; source: Workspace["source"]; manifestFile?: "package.json" | "project.json" } | null {
  const pnpm = join(dir, "pnpm-workspace.yaml");
  if (existsSync(pnpm)) {
    try {
      return { patterns: parsePnpmWorkspace(readFileSync(pnpm, "utf8")), source: "pnpm-workspace.yaml" };
    } catch {
      return null;
    }
  }
  const pkg = readJson(join(dir, "package.json")) as PackageJson | null;
  const ws = pkg?.workspaces;
  const list = Array.isArray(ws) ? ws : ws && typeof ws === "object" ? (ws as { packages?: unknown }).packages : undefined;
  if (Array.isArray(list)) {
    return { patterns: list.filter((p): p is string => typeof p === "string" && p.length > 0), source: "package.json" };
  }
  const lerna = readJson(join(dir, "lerna.json"));
  if (lerna) {
    const pkgs = Array.isArray(lerna.packages)
      ? lerna.packages.filter((p): p is string => typeof p === "string" && p.length > 0)
      : lerna.useWorkspaces === true
        ? null
        : ["packages/*"];
    if (pkgs) return { patterns: pkgs, source: "lerna.json" };
  }
  const rush = readJson(join(dir, "rush.json"), true);
  if (rush && Array.isArray(rush.projects)) {
    const folders = rush.projects
      .map((p) => (p && typeof p === "object" ? (p as { projectFolder?: unknown }).projectFolder : undefined))
      .filter((p): p is string => typeof p === "string" && p.length > 0);
    return { patterns: folders, source: "rush.json" };
  }
  const nx = readJson(join(dir, "nx.json"));
  if (nx) {
    return { patterns: ["**"], source: "nx.json", manifestFile: "project.json" };
  }
  return null;
}

const workspaceCache = new AsyncLocalStorage<Map<string, Workspace | null>>();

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

/** Read the workspace rooted at `root` (absolute), or null when `root` declares no workspaces. */
export function readWorkspace(root: string): Workspace | null {
  const key = resolve(root);
  const cache = workspaceCache.getStore();
  if (cache?.has(key)) return cache.get(key)!;
  const declared = patternsIn(key);
  let ws: Workspace | null = null;
  if (declared) {
    const manifestFile = declared.manifestFile ?? "package.json";
    const positive = declared.patterns.filter((p) => !p.startsWith("!")).map((p) => p.replace(/^\.\//, "").replace(/\/+$/, ""));
    const negative = declared.patterns.filter((p) => p.startsWith("!")).map((p) => p.slice(1).replace(/^\.\//, ""));
    // `!dir/` names a directory: everything below it is excluded, not just its own package.json.
    const excluded = negative.flatMap((n) => {
      const dir = n.replace(/\/+$/, "");
      return n.endsWith("/") && !dir.endsWith("/**") ? [`${dir}/${manifestFile}`, `${dir}/**`] : [`${dir}/${manifestFile}`];
    });
    const baseIgnore = manifestFile === "project.json"
      ? ["**/node_modules/**", "**/.git/**", "**/dist/**", "**/build/**", "**/out/**", "**/.nx/**"]
      : ["**/node_modules/**", "**/.git/**"];
    const found = positive.length
      ? globSync(positive.map((p) => `${p}/${manifestFile}`), {
          cwd: key,
          ignore: [...baseIgnore, ...excluded],
          onlyFiles: true,
          dot: false,
          expandDirectories: false,
          followSymbolicLinks: false,
        })
      : [];
    const packages: WorkspacePackage[] = [];
    for (const f of found.map(toPosix).sort()) {
      const abs = join(key, f);
      if (isSymlink(abs) || !isInsideRoot(key, abs)) continue;
      const dir = posix.dirname(f);
      if (dir === ".") continue;
      const pkgName = manifestFile === "project.json"
        ? (readJson(join(key, dir, "package.json"))?.name ?? readJson(abs)?.name)
        : readJson(abs)?.name;
      packages.push({ dir, name: typeof pkgName === "string" ? pkgName : null, hasConfig: existsSync(join(key, dir, CONFIG_FILE)) });
    }
    ws = { root: key, source: declared.source, packages };
  }
  cache?.set(key, ws);
  return ws;
}

/**
 * The workspace that `dir` belongs to: the nearest directory at or above it that
 * declares workspaces and lists `dir` (or is `dir`). Stops at the git repository root.
 */
export function findWorkspace(dir: string): Workspace | null {
  const start = resolve(dir);
  for (let current = start; ; ) {
    const ws = readWorkspace(current);
    if (ws) {
      const rel = toPosix(relative(ws.root, start)) || ".";
      if (rel === "." || ws.packages.some((p) => rel === p.dir || rel.startsWith(`${p.dir}/`))) return ws;
    }
    if (existsSync(join(current, ".git"))) return null;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** A Callsign project in a workspace. */
export interface WorkspaceProject {
  /** Absolute path. */
  root: string;
  /** Relative to the workspace root ("." for the root itself). */
  dir: string;
  /** Package name, or null (e.g. for the root). */
  name: string | null;
}

/** Whether a root callsign.config.json defines its own project (has an explicit `namespace`), rather than acting purely as a shared base config for `extends: "//"`. */
export function isRootProjectConfig(root: string): boolean {
  const path = join(root, CONFIG_FILE);
  if (!existsSync(path)) return false;
  const raw = readJson(path);
  // If invalid JSON or explicitly has a namespace, treat it as a root project so errors are surfaced.
  return raw === null || typeof raw.namespace === "string";
}

/**
 * The Callsign projects to run when a command starts in `cwd`, or null for a
 * plain single project (the behavior without workspaces). It is a list only when
 * `cwd` is a workspace root and at least one workspace package has its own
 * callsign.config.json; the root is included when its config declares a
 * namespace (a root config without `namespace` is a shared base config only).
 */
export function listProjects(cwd: string): WorkspaceProject[] | null {
  const ws = readWorkspace(cwd);
  if (!ws) return null;
  const withConfig = ws.packages.filter((p) => p.hasConfig);
  if (withConfig.length === 0) return null;
  const projects: WorkspaceProject[] = withConfig.map((p) => ({ root: join(ws.root, p.dir), dir: p.dir, name: p.name }));
  if (isRootProjectConfig(ws.root)) {
    const name = readJson(join(ws.root, "package.json"))?.name;
    projects.unshift({ root: ws.root, dir: ".", name: typeof name === "string" ? name : null });
  }
  return projects;
}

// ---------------------------------------------------------------- package imports

/** `@scope/name/sub/path` -> name `@scope/name`, subpath `./sub/path`. */
export function splitSpecifier(spec: string): { name: string; subpath: string } | null {
  if (spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("#") || /^[a-z]+:/i.test(spec)) return null;
  const parts = spec.split("/");
  const n = spec.startsWith("@") ? 2 : 1;
  if (parts.length < n || parts.slice(0, n).some((p) => !p)) return null;
  const rest = parts.slice(n).join("/");
  return { name: parts.slice(0, n).join("/"), subpath: rest ? `./${rest}` : "." };
}

/** Conditions tried in `exports`, most source-like first. */
const CONDITIONS = ["source", "development", "types", "import", "module", "require", "node", "default"];

/** Targets of one `exports` value, most source-like first. */
function conditionTargets(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(conditionTargets);
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = [...CONDITIONS.filter((c) => c in obj), ...Object.keys(obj).filter((k) => !CONDITIONS.includes(k))];
    return keys.flatMap((k) => conditionTargets(obj[k]));
  }
  return [];
}

/** Targets that `exports` gives for `subpath` (`.` or `./x`), with one `*` pattern supported. */
function exportTargets(exportsField: unknown, subpath: string): string[] | null {
  if (exportsField === undefined || exportsField === null) return null;
  const isMap = typeof exportsField === "object" && !Array.isArray(exportsField) && Object.keys(exportsField).some((k) => k.startsWith("."));
  if (!isMap) return subpath === "." ? conditionTargets(exportsField) : [];
  const map = exportsField as Record<string, unknown>;
  if (subpath in map) return conditionTargets(map[subpath]);
  for (const [key, value] of Object.entries(map)) {
    const star = key.indexOf("*");
    if (star < 0) continue;
    const head = key.slice(0, star);
    const tail = key.slice(star + 1);
    if (subpath.startsWith(head) && subpath.endsWith(tail) && subpath.length >= head.length + tail.length) {
      const middle = subpath.slice(head.length, subpath.length - tail.length);
      return conditionTargets(value).map((t) => t.replaceAll("*", middle));
    }
  }
  return [];
}

/**
 * Map a compiled build output path back to candidate `src/` paths.
 * Handles both nested dual-build prefixes (`dist/esm/`, `dist/cjs/`, `build/esm/`, `lib/cjs/`, ...)
 * and single leading build directories (`dist/`, `build/`, `lib/`, `out/`, `esm/`, `cjs/`).
 */
function sourceCandidatesFromBuild(clean: string): string[] {
  const out: string[] = [];
  const nested = clean.replace(/^(?:dist|build|lib|out)\/(?:esm|cjs|mjs|es|types)\//, "src/");
  if (nested !== clean) out.push(nested.replace(/\.(m|c)?jsx?$/, ""));
  const single = clean.replace(/^(?:dist|build|lib|out|esm|cjs)\//, "src/");
  if (single !== clean) out.push(single.replace(/\.(m|c)?jsx?$/, ""));
  return out;
}

/**
 * Package-relative paths (without required extensions) where the source of
 * `subpath` may be. Build output (`dist/index.js`, `dist/esm/http.js`, `dist/index.d.ts`) is mapped
 * back to `src/`, since Callsign reads source, not compiled files.
 */
export function entryCandidates(pkg: PackageJson, subpath: string): string[] {
  const targets: string[] = [];
  const fromExports = exportTargets(pkg.exports, subpath);
  if (fromExports) targets.push(...fromExports);
  else if (subpath === ".") {
    for (const f of [pkg.source, pkg.module, pkg.main, pkg.types, pkg.typings]) if (typeof f === "string") targets.push(f);
  } else targets.push(subpath);
  if (subpath === ".") targets.push("./src/index", "./index");
  else targets.push(`./src/${subpath.slice(2)}`);
  const out: string[] = [];
  for (const t of targets) {
    const clean = posix.normalize(t.replace(/^\.\//, "")).replace(/\.d\.(m|c)?ts$/, "");
    if (clean.startsWith("..") || posix.isAbsolute(clean)) continue;
    out.push(clean);
    out.push(...sourceCandidatesFromBuild(clean));
  }
  return [...new Set(out)];
}

/** Candidate project-relative paths for a Node.js `package.json` `#imports` specifier, or null. */
export type SubpathImportResolver = (from: string, source: string) => string[] | null;

/** Targets that a `package.json` `imports` map gives for a `#` specifier, with single-`*` wildcards. */
function importTargets(importsField: unknown, specifier: string): string[] | null {
  if (!importsField || typeof importsField !== "object" || Array.isArray(importsField)) return null;
  const map = importsField as Record<string, unknown>;
  if (specifier in map) return conditionTargets(map[specifier]);
  let best: { prefixLen: number; keyLen: number; middle: string; value: unknown } | null = null;
  for (const [key, value] of Object.entries(map)) {
    const star = key.indexOf("*");
    if (star < 0 || key.indexOf("*", star + 1) >= 0) continue;
    const head = key.slice(0, star);
    const tail = key.slice(star + 1);
    if (specifier.startsWith(head) && specifier.endsWith(tail) && specifier.length >= head.length + tail.length) {
      const middle = specifier.slice(head.length, specifier.length - tail.length);
      if (!best || head.length > best.prefixLen || (head.length === best.prefixLen && key.length > best.keyLen)) {
        best = { prefixLen: head.length, keyLen: key.length, middle, value };
      }
    }
  }
  if (!best) return null;
  return conditionTargets(best.value).map((t) => t.replaceAll("*", () => best!.middle));
}

/**
 * Node.js `package.json` `#imports` resolution for a project.
 * Each file uses the nearest `package.json` in its directory or a parent directory
 * inside `root` (never crossing `root` or following symlinks outside it).
 */
export function subpathImportResolver(root: string): SubpathImportResolver {
  const rootAbs = resolve(root);
  const nearest = new Map<string, string | null>();
  const importsByPkg = new Map<string, unknown>();

  const pkgFor = (dir: string): string | null => {
    if (nearest.has(dir)) return nearest.get(dir)!;
    const candidate = dir === "." ? "package.json" : `${dir}/package.json`;
    const abs = join(rootAbs, candidate);
    let found: string | null = null;
    if (existsSync(abs)) {
      found = isInsideRoot(rootAbs, abs) ? candidate : null;
    } else if (dir !== ".") {
      found = pkgFor(posix.dirname(dir));
    }
    nearest.set(dir, found);
    return found;
  };

  const loadImports = (pkgRel: string): unknown => {
    if (!importsByPkg.has(pkgRel)) {
      const abs = join(rootAbs, pkgRel);
      const pkg = isInsideRoot(rootAbs, abs) ? readJson(abs) : null;
      importsByPkg.set(pkgRel, pkg?.imports ?? null);
    }
    return importsByPkg.get(pkgRel);
  };

  return (from, source) => {
    if (!source.startsWith("#")) return null;
    const pkgRel = pkgFor(posix.dirname(from));
    if (!pkgRel) return null;
    const targets = importTargets(loadImports(pkgRel), source);
    if (!targets || targets.length === 0) return null;
    const pkgDir = posix.dirname(pkgRel);
    const out: string[] = [];
    for (const t of targets) {
      if (!t.startsWith("./")) continue;
      const cleanPkgRel = posix.normalize(t.replace(/^\.\//, "")).replace(/\.d\.(m|c)?ts$/, "");
      if (cleanPkgRel === ".." || cleanPkgRel.startsWith("../") || posix.isAbsolute(cleanPkgRel)) continue;
      for (const candidate of [cleanPkgRel, ...sourceCandidatesFromBuild(cleanPkgRel)]) {
        const projectRel = posix.normalize(pkgDir === "." ? candidate : posix.join(pkgDir, candidate));
        if (projectRel === ".." || projectRel.startsWith("../") || posix.isAbsolute(projectRel)) continue;
        out.push(projectRel);
      }
    }
    return out.length > 0 ? [...new Set(out)] : null;
  };
}

/** A workspace package that a project imports by name. */
export interface ImportedPackage {
  /** Absolute directory of the package. */
  root: string;
  /** Package directory relative to the importing project's root, or null when it is outside the project. */
  inProject: string | null;
  /** Package-relative candidate paths of the imported entry. */
  candidates: string[];
}

/** Resolves bare imports of workspace packages, as seen from one project. */
class WorkspaceModules {
  private readonly byName = new Map<string, { dir: string; pkg: PackageJson }>();
  private readonly nested: string[];

  constructor(
    readonly workspace: Workspace,
    /** Absolute root of the importing project. */
    readonly projectRoot: string,
    /** Directories (relative to `projectRoot`) of nested projects with their own config: scanned as those projects, not as part of this one. */
    nested: string[] = [],
  ) {
    const allNested = new Set(nested);
    const checkedDirs = new Set<string>();
    for (const p of workspace.packages) {
      const rel = toPosix(relative(projectRoot, join(workspace.root, p.dir)));
      if (rel !== "" && !rel.startsWith("..") && !posix.isAbsolute(rel)) {
        if (p.hasConfig) allNested.add(rel);
        const parts = rel.split("/");
        for (let i = 1; i < parts.length; i++) {
          const prefix = parts.slice(0, i).join("/");
          if (checkedDirs.has(prefix)) continue;
          checkedDirs.add(prefix);
          if (existsSync(join(projectRoot, prefix, CONFIG_FILE))) allNested.add(prefix);
        }
      }
      if (!p.name || this.byName.has(p.name)) continue;
      const pkg = readJson(join(workspace.root, p.dir, "package.json")) as PackageJson | null;
      if (pkg) this.byName.set(p.name, { dir: p.dir, pkg });
    }
    this.nested = [...allNested];
  }

  /** The workspace package that a bare specifier names, or null. */
  find(spec: string): ImportedPackage | null {
    const parts = splitSpecifier(spec);
    if (!parts) return null;
    const hit = this.byName.get(parts.name);
    if (!hit) return null;
    const root = join(this.workspace.root, hit.dir);
    const rel = toPosix(relative(this.projectRoot, root));
    // A package inside a nested project is not among this project's files: treat it as external.
    const inNested = this.nested.some((d) => rel === d || rel.startsWith(`${d}/`));
    const inProject = rel === "" ? "." : rel.startsWith("..") || posix.isAbsolute(rel) || inNested ? null : rel;
    return { root, inProject, candidates: entryCandidates(hit.pkg, parts.subpath) };
  }
}

export type { WorkspaceModules };

/** Workspace import resolution for a project root, or null when it is not in a workspace. */
export function workspaceModules(projectRoot: string, nested: () => string[] = () => []): WorkspaceModules | null {
  const ws = findWorkspace(projectRoot);
  return ws && ws.packages.length ? new WorkspaceModules(ws, resolve(projectRoot), nested()) : null;
}
