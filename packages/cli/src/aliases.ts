/**
 * TypeScript path aliases (`compilerOptions.paths` and `baseUrl`), so an import
 * like `@/lib/errors` can be followed to a scanned file.
 *
 * Each file uses the nearest tsconfig.json (or jsconfig.json) in its directory or
 * a parent directory inside the project, like editors do. `extends` is followed
 * when it is a relative path inside the project; configs from packages
 * (`"extends": "@tsconfig/node22"`) and files outside the project are not read.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { isInsideRoot } from "./boundary.js";

/**
 * Candidate project-relative paths (before adding extensions) for an aliased import, or null when no alias applies.
 * `viaPaths` is false when only the `baseUrl` fallback produced the candidates: a bare package specifier such as
 * `@nestjs/common` matches that too, so it must not be reported as an alias that failed to resolve.
 */
export type AliasResolver = (from: string, source: string) => { candidates: string[]; viaPaths: boolean } | null;

interface Aliases {
  /** Project-relative directory that `paths` targets are relative to. */
  pathsBase: string;
  paths: [pattern: string, targets: string[]][];
  /** Project-relative `baseUrl` directory, or null. */
  baseUrl: string | null;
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

/**
 * Read one config (project-relative path) and the configs it extends. Returns
 * null when it cannot be read.
 */
function readConfig(root: string, file: string, seen: Set<string>): Aliases | null {
  if (seen.has(file)) return null;
  seen.add(file);
  let json: { extends?: unknown; compilerOptions?: { baseUrl?: unknown; paths?: unknown } };
  if (!isInsideRoot(root, join(root, file))) return null;
  try {
    json = JSON.parse(stripJsonComments(readFileSync(join(root, file), "utf8")));
  } catch {
    return null;
  }
  const dir = posix.dirname(file);
  // Parents first, so this file's options override them (each option replaces the inherited one).
  let result: Aliases = { pathsBase: dir, paths: [], baseUrl: null };
  const parents = typeof json.extends === "string" ? [json.extends] : Array.isArray(json.extends) ? json.extends : [];
  for (const parent of parents) {
    if (typeof parent !== "string" || !(parent.startsWith("./") || parent.startsWith("../"))) continue;
    const target = inside(posix.join(dir, parent));
    if (!target) continue;
    const withExt = target.endsWith(".json") ? target : `${target}.json`;
    const inherited = readConfig(root, withExt, seen);
    if (inherited) {
      // TypeScript 5 applies array entries in order, each overriding option by option rather than wholesale.
      const hasPaths = inherited.paths.length > 0;
      const baseUrl = inherited.baseUrl ?? result.baseUrl;
      result = {
        baseUrl,
        paths: hasPaths ? inherited.paths : result.paths,
        pathsBase: baseUrl ?? (hasPaths ? inherited.pathsBase : result.pathsBase),
      };
    }
  }
  const opts = json.compilerOptions ?? {};
  let pathsDefinedHere = false;
  if (typeof opts.baseUrl === "string") {
    result = { ...result, baseUrl: inside(posix.join(dir, opts.baseUrl)) };
  }
  if (opts.paths && typeof opts.paths === "object") {
    pathsDefinedHere = true;
    const paths: [string, string[]][] = [];
    for (const [pattern, targets] of Object.entries(opts.paths as Record<string, unknown>)) {
      if (Array.isArray(targets)) paths.push([pattern, targets.filter((t): t is string => typeof t === "string")]);
    }
    result = { ...result, paths };
  }
  // Without baseUrl, paths are relative to the config that declares them; with it, to baseUrl.
  if (result.baseUrl !== null) result = { ...result, pathsBase: result.baseUrl };
  else if (pathsDefinedHere) result = { ...result, pathsBase: dir };
  return result;
}

/** Which targets a pattern maps `source` to, and how specific the match is (longer prefix wins, exact beats all). */
function match(pattern: string, source: string): { score: number; star: string } | null {
  const star = pattern.indexOf("*");
  if (star < 0) return pattern === source ? { score: Infinity, star: "" } : null;
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  if (source.length < prefix.length + suffix.length || !source.startsWith(prefix) || !source.endsWith(suffix))
    return null;
  return { score: prefix.length, star: source.slice(prefix.length, source.length - suffix.length) };
}

function resolveWith(aliases: Aliases, source: string): { candidates: string[]; viaPaths: boolean } | null {
  let best: { score: number; star: string; targets: string[] } | null = null;
  for (const [pattern, targets] of aliases.paths) {
    const m = match(pattern, source);
    if (m && (!best || m.score > best.score)) best = { ...m, targets };
  }
  if (best) {
    const candidates = best.targets
      .map((t) =>
        inside(
          posix.join(
            aliases.pathsBase,
            t.replaceAll("*", () => best!.star),
          ),
        ),
      )
      .filter((t): t is string => t !== null);
    return { candidates, viaPaths: true };
  }
  if (aliases.baseUrl !== null) {
    const p = inside(posix.join(aliases.baseUrl, source));
    if (p) return { candidates: [p], viaPaths: false };
  }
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
  const byConfig = new Map<string, Aliases | null>();
  const load = (file: string) => {
    if (!byConfig.has(file)) byConfig.set(file, readConfig(root, file, new Set()));
    return byConfig.get(file)!;
  };
  if (typeof setting === "string") {
    const file = inside(setting.replace(/\\/g, "/"));
    if (!file) return null;
    return (_from, source) => {
      const a = load(file);
      return a ? resolveWith(a, source) : null;
    };
  }
  const nearest = new Map<string, string | null>();
  const configFor = (dir: string): string | null => {
    if (nearest.has(dir)) return nearest.get(dir)!;
    let found: string | null = null;
    for (const name of CONFIG_NAMES) {
      const candidate = dir === "." ? name : `${dir}/${name}`;
      if (existsSync(join(root, candidate))) {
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
    return a ? resolveWith(a, source) : null;
  };
}
