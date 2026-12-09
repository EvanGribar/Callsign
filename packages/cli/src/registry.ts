import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { resolveInside } from "./boundary.js";
import { compareSites, formatIssues, groupBy, versionProblem } from "./util.js";
import { CODE_PATTERN } from "./ids.js";
import type { ErrorSite } from "./scan.js";

const SCHEMA_VERSION = 1;

const entrySchema = z
  .object({
    status: z.enum(["active", "retired"]),
    file: z.string(),
    symbol: z.string().nullable(),
    kind: z.string().nullable(),
    message: z.string().nullable(),
  })
  .strict();

const registrySchema = z
  .object({
    schemaVersion: z.literal(SCHEMA_VERSION),
    namespace: z.string(),
    errors: z.record(z.string().regex(CODE_PATTERN, "invalid identifier format"), entrySchema),
  })
  .strict();

export type RegistryEntry = z.output<typeof entrySchema>;
export type Registry = z.output<typeof registrySchema>;

export class RegistryError extends Error {
  constructor(
    message: string,
    readonly details: string[] = [],
  ) {
    super(message);
    this.name = "RegistryError";
  }
}

export function emptyRegistry(namespace: string): Registry {
  return { schemaVersion: SCHEMA_VERSION, namespace, errors: {} };
}

/** Absolute registry path; throws BoundaryError if it would leave the project root. */
export function registryPath(root: string, relative: string): string {
  return resolveInside(root, relative, "registry");
}

/** Parse and validate one registry document. */
function parseRegistry(text: string, label = ""): Registry {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new RegistryError(`Registry${label} is not valid JSON`, [(err as Error).message]);
  }
  // JSON.parse keeps "__proto__" as an own key, which schema validation would silently drop,
  // losing that entry on the next write. Reject it as the invalid identifier it is.
  const errorsKey = (raw as { errors?: unknown } | null)?.errors;
  if (typeof errorsKey === "object" && errorsKey !== null && Object.prototype.hasOwnProperty.call(errorsKey, "__proto__")) {
    throw new RegistryError(`Registry${label} failed validation`, ["errors.__proto__: invalid identifier format"]);
  }
  const stale = versionProblem(raw, "schemaVersion", SCHEMA_VERSION);
  if (stale) throw new RegistryError(`Registry${label} has an unsupported format version`, [stale]);
  const parsed = registrySchema.safeParse(raw);
  if (!parsed.success) {
    throw new RegistryError(
      `Registry${label} failed validation`,
      formatIssues(parsed.error.issues),
    );
  }
  return parsed.data;
}

/**
 * The two sides of a file that git left with conflict markers, or null when it
 * has none. Handles the default, diff3 and zdiff3 styles (the base section is dropped).
 */
export function conflictSides(text: string): [ours: string, theirs: string] | null {
  if (!/^<{7}(?: |$)/m.test(text)) return null;
  const ours: string[] = [];
  const theirs: string[] = [];
  let state: "both" | "ours" | "base" | "theirs" = "both";
  for (const line of text.split(/(?<=\n)/)) {
    const bare = line.replace(/\r?\n$/, "");
    if (/^<{7}(?: |$)/.test(bare) && state === "both") state = "ours";
    else if (/^\|{7}(?: |$)/.test(bare) && state === "ours") state = "base";
    else if (bare === "=======" && (state === "ours" || state === "base")) state = "theirs";
    else if (/^>{7}(?: |$)/.test(bare) && state === "theirs") state = "both";
    else {
      if (state !== "theirs" && state !== "base") ours.push(line);
      if (state !== "ours" && state !== "base") theirs.push(line);
    }
  }
  if (state !== "both") throw new RegistryError("Registry has unbalanced merge conflict markers");
  return [ours.join(""), theirs.join("")];
}

/**
 * Combine both sides of a registry merge conflict. Every code from either side
 * is kept, so no code can be reused; when both sides have a code, an active
 * entry wins over a retired one. `generate` then brings the entries in step
 * with the merged source.
 */
function mergeSides(ours: Registry, theirs: Registry): Registry {
  if (ours.namespace !== theirs.namespace) {
    throw new RegistryError("Registry merge conflict changes the namespace", [
      `one side has ${ours.namespace}, the other ${theirs.namespace}; restore the intended one and run generate`,
    ]);
  }
  const errors: Record<string, RegistryEntry> = { ...theirs.errors };
  for (const [code, entry] of Object.entries(ours.errors)) {
    const other = errors[code];
    if (!other || entry.status === "active" || other.status === "retired") errors[code] = entry;
  }
  return { schemaVersion: SCHEMA_VERSION, namespace: ours.namespace, errors };
}

export interface ReadRegistry {
  registry: Registry | null;
  /** True when the file had git merge conflict markers; `registry` is then both sides combined. */
  conflicted: boolean;
}

/** Read the registry, combining both sides if git left merge conflict markers in it. */
export function readRegistry(path: string): ReadRegistry {
  if (!existsSync(path)) return { registry: null, conflicted: false };
  return parseRegistryText(readFileSync(path, "utf8"));
}

/** Parse registry text (e.g. from `git show`), combining both sides of a merge conflict. */
export function parseRegistryText(text: string): ReadRegistry & { registry: Registry } {
  const sides = conflictSides(text);
  if (!sides) return { registry: parseRegistry(text), conflicted: false };
  return {
    registry: mergeSides(parseRegistry(sides[0], " (our side of the merge conflict)"), parseRegistry(sides[1], " (their side of the merge conflict)")),
    conflicted: true,
  };
}

/**
 * Load the registry. Returns null when it does not exist; throws RegistryError when corrupt.
 * A registry with git merge conflict markers loads as both sides combined.
 */
export function loadRegistry(path: string): Registry | null {
  return readRegistry(path).registry;
}

/** Deterministic serialization: sorted codes, fixed field order, trailing newline. */
export function serializeRegistry(registry: Registry): string {
  const errors: Record<string, RegistryEntry> = {};
  for (const code of Object.keys(registry.errors).sort()) {
    const e = registry.errors[code]!;
    errors[code] = { status: e.status, file: e.file, symbol: e.symbol, kind: e.kind, message: e.message };
  }
  return (
    JSON.stringify({ schemaVersion: SCHEMA_VERSION, namespace: registry.namespace, errors }, null, 2) + "\n"
  );
}

export function writeRegistry(path: string, registry: Registry): boolean {
  const next = serializeRegistry(registry);
  if (existsSync(path) && readFileSync(path, "utf8") === next) return false;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, next);
  return true;
}

export type Location = Pick<RegistryEntry, "file" | "symbol" | "kind" | "message">;

/**
 * Whether a code found in source may come back to life from a retired record.
 * Reverting a deletion, or moving the throw to another file, is the same
 * error again. A different error type, function or message is not.
 */
export function isSameError(site: Location, entry: Location): boolean {
  if (site.kind !== entry.kind) return false;
  if (site.symbol === entry.symbol && (site.symbol !== null || site.file === entry.file)) return true;
  return site.message !== null && site.message === entry.message;
}

export interface Duplicate {
  code: string;
  sites: ErrorSite[];
}

export function findDuplicates(sites: ErrorSite[]): Duplicate[] {
  const byCode = groupBy(
    sites.filter((s) => s.code),
    (s) => s.code!,
  );
  return [...byCode.entries()]
    .filter(([, list]) => list.length > 1)
    .map(([code, list]) => ({ code, sites: list }))
    .sort((a, b) => a.code.localeCompare(b.code));
}

export interface RegistryChange {
  code: string;
  change: "added" | "updated" | "retired" | "reactivated";
  fields?: string[];
}

/**
 * Compute the registry that matches the identified sites in source.
 * - Codes found in source become/stay active with their current location.
 * - Codes no longer in source are retired, never deleted or reused.
 * - A duplicated code that is already registered keeps its registered entry,
 *   so a copy can never take over the original's record. A duplicated code
 *   that is not registered yet is recorded at its first occurrence (by path,
 *   then position). Duplicates are reported separately (see duplicates.ts).
 */
export function reconcile(
  namespace: string,
  sites: ErrorSite[],
  previous: Registry | null,
): { registry: Registry; changes: RegistryChange[] } {
  const prev = previous?.errors ?? {};
  const next: Record<string, RegistryEntry> = {};
  const changes: RegistryChange[] = [];

  const counts = new Map<string, number>();
  for (const site of sites) if (site.code) counts.set(site.code, (counts.get(site.code) ?? 0) + 1);

  const ordered = [...sites].sort(compareSites);
  for (const site of ordered) {
    if (!site.code || next[site.code]) continue;
    const registered = prev[site.code];
    // A retired code on a different error stays retired: it never comes back as another error's code.
    if (registered?.status === "retired" && !isSameError(site, registered)) continue;
    if (registered && counts.get(site.code)! > 1) {
      next[site.code] = { ...registered, status: "active" };
      if (registered.status === "retired") changes.push({ code: site.code, change: "reactivated" });
      continue;
    }
    const entry: RegistryEntry = {
      status: "active",
      file: site.file,
      symbol: site.symbol,
      kind: site.kind,
      message: site.message,
    };
    next[site.code] = entry;
    const old = prev[site.code];
    if (!old) {
      changes.push({ code: site.code, change: "added" });
    } else if (old.status === "retired") {
      changes.push({ code: site.code, change: "reactivated" });
    } else {
      const fields = (["file", "symbol", "kind", "message"] as const).filter((k) => old[k] !== entry[k]);
      if (fields.length > 0) changes.push({ code: site.code, change: "updated", fields });
    }
  }

  for (const [code, old] of Object.entries(prev)) {
    if (next[code]) continue;
    next[code] = { ...old, status: "retired" };
    if (old.status === "active") changes.push({ code, change: "retired" });
  }

  changes.sort((a, b) => a.code.localeCompare(b.code));
  return { registry: { schemaVersion: SCHEMA_VERSION, namespace, errors: next }, changes };
}
