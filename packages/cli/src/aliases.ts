/**
 * TypeScript path aliases (`compilerOptions.paths` and `baseUrl`), so an import
 * like `@/lib/errors` can be followed to a scanned file.
 *
 * Each file uses the nearest tsconfig.json (or jsconfig.json) in its directory or
 * a parent directory inside the project, like editors do. Relative `extends` and
 * solution-style `references` are followed up to the workspace or git repository
 * root boundary; configs from packages (`"extends": "@tsconfig/node22"`) and
 * files outside the allowed boundary are not read.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { isInsideRoot } from "./boundary.js";
import { toPosix } from "./util.js";
import { findWorkspace } from "./workspaces.js";

/**
 * Candidate project-relative paths (before adding extensions) for an aliased import, or null when no alias applies.
 * `viaPaths` is false when only the `baseUrl` fallback produced the candidates: a bare package specifier such as
 * `@nestjs/common` matches that too, so it must not be reported as an alias that failed to resolve.
 */
export type AliasResolver = (from: string, source: string) => { candidates: string[]; viaPaths: boolean } | null;

interface Aliases {
  /** Absolute directory that `paths` targets are relative to. */
  pathsBaseAbs: string;
  paths: [pattern: string, targets: string[]][];
  /** Absolute `baseUrl` directory, or null. */
  baseUrlAbs: string | null;
  /** Referenced project configs (from solution-style `references`). */
  references: Aliases[];
}

/** Strip comments and trailing commas from JSON with comments (tsconfig's format). */
export function stripJsonComments(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === '"') {
      const start = i++;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      out += text.slice(start, ++i);
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  // Trailing commas: `,` followed only by whitespace before `}` or `]` (strings are intact, so look outside them).
  let result = "";
  for (let j = 0; j < out.length; j++) {
    const ch = out[j]!;
    if (ch === '"') {
      const start = j++;
      while (j < out.length && out[j] !== '"') j += out[j] === "\\" ? 2 : 1;
      result += out.slice(start, j + 1);
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k]!)) k++;
      if (out[k] === "}" || out[k] === "]") continue;
    }
    result += ch;
  }
  return result;
}

/** A path inside the project, or null when it leaves it. */
function inside(p: string): string | null {
  const n = posix.normalize(p);
  return n === ".." || n.startsWith("../") || posix.isAbsolute(n) ? null : n;
}

/** Convert an absolute path to a project-relative POSIX path, or null when outside `rootAbs`. */
function toProjectRel(rootAbs: string, targetAbs: string): string | null {
  const rel = toPosix(relative(rootAbs, targetAbs));
  if (rel === "") return ".";
  return rel === ".." || rel.startsWith("../") || isAbsolute(rel) || posix.isAbsolute(rel) ? null : rel;
}

/** The nearest directory at or above `dir` that holds a `.git`, or null outside a repository. */
function findRepoRoot(dir: string): string | null {
  for (let current = resolve(dir); ; ) {
    if (existsSync(join(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Outermost directory that parent `extends` / `references` configs may be read from:
 * the git repository root or workspace root when inside one, otherwise the project root.
 */
function configBoundary(rootAbs: string): string {
  const repoRoot = findRepoRoot(rootAbs);
  const ws = findWorkspace(rootAbs);
  return repoRoot ?? ws?.root ?? rootAbs;
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Resolve a `references[].path` target to a tsconfig file path. */
function resolveReferenceFile(dirAbs: string, refPath: string): string {
  const targetAbs = resolve(dirAbs, refPath);
  if (targetAbs.endsWith(".json")) return targetAbs;
  const dirConfig = join(targetAbs, "tsconfig.json");
  if (existsSync(dirConfig) || isDirectory(targetAbs)) return dirConfig;
  return `${targetAbs}.json`;
}

/** Resolve an `extends` target to a tsconfig file path. */
function resolveExtendsFile(dirAbs: string, parent: string): string {
  const targetAbs = resolve(dirAbs, parent);
  if (targetAbs.endsWith(".json")) return targetAbs;
  const withJson = `${targetAbs}.json`;
  if (existsSync(withJson)) return withJson;
  const dirConfig = join(targetAbs, "tsconfig.json");
  if (existsSync(dirConfig)) return dirConfig;
  return withJson;
}

/** Substitute TypeScript 5.5+ `${configDir}` placeholders with the inheriting leaf config directory. */
function substituteConfigDir(value: string, leafDirAbs: string): string {
  return value.includes("${configDir}") ? value.replaceAll("${configDir}", () => leafDirAbs) : value;
}

interface RawTsConfig {
  extends?: unknown;
  compilerOptions?: { baseUrl?: unknown; paths?: unknown };
  references?: unknown;
}

/**
 * Read one config (absolute path) and the configs it extends (and, for leaf/referenced
 * configs, its `references`). Returns null when it cannot be read or escapes `boundaryAbs`.
 */
function readConfig(
  boundaryAbs: string,
  fileAbs: string,
  leafDirAbs: string,
  seenExtends: Set<string>,
  seenRefs: Set<string>,
  loadReferences: boolean,
): Aliases | null {
  if (seenExtends.has(fileAbs)) return null;
  if (!isInsideRoot(boundaryAbs, fileAbs)) return null;
  let json: RawTsConfig;
  try {
    const parsed: unknown = JSON.parse(stripJsonComments(readFileSync(fileAbs, "utf8")));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    json = parsed as RawTsConfig;
  } catch {
    return null;
  }
  const nextSeenExtends = new Set(seenExtends);
  nextSeenExtends.add(fileAbs);
  const dirAbs = dirname(fileAbs);
  // Parents first, so this file's options override them (each option replaces the inherited one).
  let result: Aliases = { pathsBaseAbs: dirAbs, paths: [], baseUrlAbs: null, references: [] };
  const parents = typeof json.extends === "string" ? [json.extends] : Array.isArray(json.extends) ? json.extends : [];
  for (const parent of parents) {
    if (typeof parent !== "string" || !(parent.startsWith("./") || parent.startsWith("../"))) continue;
    const parentAbs = resolveExtendsFile(dirAbs, parent);
    const inherited = readConfig(boundaryAbs, parentAbs, leafDirAbs, nextSeenExtends, seenRefs, false);
    if (inherited) {
      // TypeScript 5 applies array entries in order, each overriding option by option rather than wholesale.
      const hasPaths = inherited.paths.length > 0;
      const baseUrlAbs = inherited.baseUrlAbs ?? result.baseUrlAbs;
      result = {
        baseUrlAbs,
        paths: hasPaths ? inherited.paths : result.paths,
        pathsBaseAbs: baseUrlAbs ?? (hasPaths ? inherited.pathsBaseAbs : result.pathsBaseAbs),
        references: result.references,
      };
    }
  }
  const opts = json.compilerOptions ?? {};
  let pathsDefinedHere = false;
  if (typeof opts.baseUrl === "string") {
    result = { ...result, baseUrlAbs: resolve(dirAbs, substituteConfigDir(opts.baseUrl, leafDirAbs)) };
  }
  if (opts.paths && typeof opts.paths === "object") {
    pathsDefinedHere = true;
    const paths: [string, string[]][] = [];
    for (const [pattern, targets] of Object.entries(opts.paths as Record<string, unknown>)) {
      if (Array.isArray(targets)) {
        paths.push([
          pattern,
          targets.filter((t): t is string => typeof t === "string").map((t) => substituteConfigDir(t, leafDirAbs)),
        ]);
      }
    }
    result = { ...result, paths };
  }
  // Without baseUrl, paths are relative to the config that declares them; with it, to baseUrl.
  if (result.baseUrlAbs !== null) result = { ...result, pathsBaseAbs: result.baseUrlAbs };
  else if (pathsDefinedHere) result = { ...result, pathsBaseAbs: dirAbs };

  // Solution-style `references`: load referenced project configs, guarded against cycles.
  if (loadReferences && Array.isArray(json.references)) {
    const references: Aliases[] = [];
    for (const ref of json.references) {
      if (!ref || typeof ref !== "object") continue;
      const refPath = (ref as { path?: unknown }).path;
      if (typeof refPath !== "string" || refPath.length === 0) continue;
      const refFileAbs = resolveReferenceFile(dirAbs, refPath);
      if (seenRefs.has(refFileAbs)) continue;
      if (!isInsideRoot(boundaryAbs, refFileAbs)) continue;
      seenRefs.add(refFileAbs);
      const loadedRef = readConfig(boundaryAbs, refFileAbs, dirname(refFileAbs), new Set(), seenRefs, true);
      if (loadedRef) references.push(loadedRef);
    }
    result = { ...result, references };
  }
  return result;
}

/** Which targets a pattern maps `source` to, and how specific the match is (longer prefix wins, exact beats all). */
function match(pattern: string, source: string): { score: number; star: string } | null {
  const star = pattern.indexOf("*");
  if (star < 0) return pattern === source ? { score: Infinity, star: "" } : null;
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  if (source.length < prefix.length + suffix.length || !source.startsWith(prefix) || !source.endsWith(suffix)) return null;
  return { score: prefix.length, star: source.slice(prefix.length, source.length - suffix.length) };
}

function collectNodes(root: Aliases): Aliases[] {
  const out: Aliases[] = [];
  const visit = (node: Aliases) => {
    out.push(node);
    for (const ref of node.references) visit(ref);
  };
  visit(root);
  return out;
}

function resolveWith(rootAbs: string, aliases: Aliases, source: string): { candidates: string[]; viaPaths: boolean } | null {
  const nodes = collectNodes(aliases);
  const pathCandidates: string[] = [];
  let matchedPaths = false;
  for (const node of nodes) {
    let best: { score: number; star: string; targets: string[] } | null = null;
    for (const [pattern, targets] of node.paths) {
      const m = match(pattern, source);
      if (m && (!best || m.score > best.score)) best = { ...m, targets };
    }
    if (best) {
      matchedPaths = true;
      for (const t of best.targets) {
        const candidateAbs = resolve(node.pathsBaseAbs, t.replaceAll("*", () => best!.star));
        const rel = toProjectRel(rootAbs, candidateAbs);
        if (rel !== null) pathCandidates.push(rel);
      }
    }
  }
  if (matchedPaths) return { candidates: [...new Set(pathCandidates)], viaPaths: true };

  const baseCandidates: string[] = [];
  for (const node of nodes) {
    if (node.baseUrlAbs !== null) {
      const rel = toProjectRel(rootAbs, resolve(node.baseUrlAbs, source));
      if (rel !== null) baseCandidates.push(rel);
    }
  }
  if (baseCandidates.length > 0) return { candidates: [...new Set(baseCandidates)], viaPaths: false };
  return null;
}

const CONFIG_NAMES = ["tsconfig.json", "jsconfig.json"];

/**
 * Path alias resolution for a project. `setting` is the `tsconfig` config option:
 * a project-relative file to use for every source file, `false` to turn aliases
 * off, or undefined to use each file's nearest tsconfig.json / jsconfig.json.
 */
export function aliasResolver(root: string, setting: string | false | undefined): AliasResolver | null {
  if (setting === false) return null;
  const rootAbs = resolve(root);
  const boundaryAbs = configBoundary(rootAbs);
  const byConfig = new Map<string, Aliases | null>();
  const load = (file: string) => {
    if (!byConfig.has(file)) {
      const fileAbs = resolve(rootAbs, file);
      // The leaf config itself must stay inside the active project root; parent extends / references may walk up to boundaryAbs.
      const loaded = isInsideRoot(rootAbs, fileAbs)
        ? readConfig(boundaryAbs, fileAbs, dirname(fileAbs), new Set(), new Set([fileAbs]), true)
        : null;
      byConfig.set(file, loaded);
    }
    return byConfig.get(file)!;
  };
  if (typeof setting === "string") {
    const file = inside(setting.replace(/\\/g, "/"));
    if (!file) return null;
    return (_from, source) => {
      const a = load(file);
      return a ? resolveWith(rootAbs, a, source) : null;
    };
  }
  const nearest = new Map<string, string | null>();
  const configFor = (dir: string): string | null => {
    if (nearest.has(dir)) return nearest.get(dir)!;
    let found: string | null = null;
    for (const name of CONFIG_NAMES) {
      const candidate = dir === "." ? name : `${dir}/${name}`;
      if (existsSync(join(rootAbs, candidate))) {
        found = candidate;
        break;
      }
    }
    if (found === null && dir !== ".") found = configFor(posix.dirname(dir));
    nearest.set(dir, found);
    return found;
  };
  return (from, source) => {
    const file = configFor(posix.dirname(from));
    const a = file ? load(file) : null;
    return a ? resolveWith(rootAbs, a, source) : null;
  };
}
