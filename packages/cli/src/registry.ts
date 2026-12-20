import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { atomicWrite } from "./atomic-write.js";
import { dirname } from "node:path";
import { resolveInside } from "./boundary.js";
import { compareSites, formatIssues, groupBy, versionProblem } from "./util.js";
import { CODE_PATTERN, NAMESPACE_PATTERN } from "./ids.js";
import type { ErrorSite } from "./scan.js";
import {
  checkStrictKeys,
  expectEnum,
  expectNullableString,
  expectRecord,
  expectString,
  hasOwn,
  isPlainObject,
  type ValidationIssue,
  type ValidationResult,
} from "./validate.js";

/** What a registry without failure sites is written as: byte-identical to every earlier release. */
const BASE_VERSION = 1;
/** Written once a registry holds a failure site, and kept for good (never downgraded). */
const FAILURE_VERSION = 2;

export interface RegistryEntry {
  status: "active" | "retired";
  /** Absent for errors. `failure-site` for an explicit failure mark (schemaVersion 2). */
  type?: "failure-site";
  file: string;
  symbol: string | null;
  kind: string | null;
  message: string | null;
}

export interface Registry {
  $schema?: string;
  schemaVersion: 1 | 2;
  namespace: string;
  errors: Record<string, RegistryEntry>;
}

const REGISTRY_KEYS = new Set(["$schema", "schemaVersion", "namespace", "errors"]);
const ENTRY_KEYS = new Set(["status", "type", "file", "symbol", "kind", "message"]);
const REGISTRY_VERSIONS = [BASE_VERSION, FAILURE_VERSION] as const;
const ENTRY_STATUSES = ["active", "retired"] as const;
const FAILURE_SITE_TYPE = ["failure-site"] as const;

function validateEntry(value: unknown, path: PropertyKey[], issues: ValidationIssue[]): RegistryEntry | undefined {
  if (!isPlainObject(value)) {
    issues.push({ path, message: "expected object" });
    return undefined;
  }
  const before = issues.length;
  checkStrictKeys(value, ENTRY_KEYS, path, issues);
  const status = expectEnum(value.status, ENTRY_STATUSES, [...path, "status"], issues);
  const type =
    hasOwn(value, "type") && value.type !== undefined
      ? expectEnum(value.type, FAILURE_SITE_TYPE, [...path, "type"], issues)
      : undefined;
  const file = expectString(value.file, [...path, "file"], issues);
  const symbol = expectNullableString(value.symbol, [...path, "symbol"], issues);
  const kind = expectNullableString(value.kind, [...path, "kind"], issues);
  const message = expectNullableString(value.message, [...path, "message"], issues);
  if (issues.length > before) return undefined;
  return {
    status: status!,
    ...(type !== undefined ? { type } : {}),
    file: file!,
    symbol: symbol!,
    kind: kind!,
    message: message!,
  };
}

function validateCodeKey(key: string, keyPath: PropertyKey[], issues: ValidationIssue[]): boolean {
  if (!CODE_PATTERN.test(key)) {
    issues.push({ path: keyPath, message: "invalid identifier format" });
    return false;
  }
  return true;
}

function validateRegistry(raw: unknown): ValidationResult<Registry> {
  if (!isPlainObject(raw)) {
    return { ok: false, issues: [{ path: [], message: "expected object" }] };
  }
  const issues: ValidationIssue[] = [];
  checkStrictKeys(raw, REGISTRY_KEYS, [], issues);
  const $schema =
    hasOwn(raw, "$schema") && raw.$schema !== undefined
      ? expectString(raw.$schema, ["$schema"], issues)
      : undefined;
  const schemaVersion = expectEnum(raw.schemaVersion, REGISTRY_VERSIONS, ["schemaVersion"], issues);
  const namespace = expectString(raw.namespace, ["namespace"], issues, {
    pattern: NAMESPACE_PATTERN,
    patternMessage: "invalid namespace format",
  });
  const errors = expectRecord(raw.errors, ["errors"], issues, validateCodeKey, validateEntry);
  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    data: {
      ...($schema !== undefined ? { $schema } : {}),
      schemaVersion: schemaVersion!,
      namespace: namespace!,
      errors: errors!,
    },
  };
}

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
  return { schemaVersion: BASE_VERSION, namespace, errors: {} };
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
  const stale = versionProblem(raw, "schemaVersion", [BASE_VERSION, FAILURE_VERSION]);
  if (stale) throw new RegistryError(`Registry${label} has an unsupported format version`, [stale]);
  const parsed = validateRegistry(raw);
  if (!parsed.ok) {
    throw new RegistryError(
      `Registry${label} failed validation`,
      formatIssues(parsed.issues),
    );
  }
  if (parsed.data.schemaVersion < FAILURE_VERSION) {
    const typed = Object.entries(parsed.data.errors).find(([, e]) => e.type !== undefined);
    if (typed) {
      throw new RegistryError(`Registry${label} failed validation`, [`errors.${typed[0]}.type: failure sites need schemaVersion ${FAILURE_VERSION}`]);
    }
  }
  return parsed.data;
}

/** The version a registry is written with: 2 once it holds a failure site or already was 2, else 1. */
function versionFor(registry: Pick<Registry, "schemaVersion" | "errors">): 1 | 2 {
  if (registry.schemaVersion >= FAILURE_VERSION) return FAILURE_VERSION;
  return Object.values(registry.errors).some((e) => e.type !== undefined) ? FAILURE_VERSION : BASE_VERSION;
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
  const $schema = ours.$schema ?? theirs.$schema;
  return {
    ...($schema !== undefined ? { $schema } : {}),
    schemaVersion: versionFor({ schemaVersion: Math.max(ours.schemaVersion, theirs.schemaVersion) as 1 | 2, errors }),
    namespace: ours.namespace,
    errors,
  };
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
    errors[code] = { status: e.status, ...(e.type ? { type: e.type } : {}), file: e.file, symbol: e.symbol, kind: e.kind, message: e.message };
  }
  return (
    JSON.stringify(
      {
        ...(registry.$schema !== undefined ? { $schema: registry.$schema } : {}),
        schemaVersion: versionFor(registry),
        namespace: registry.namespace,
        errors,
      },
      null,
      2,
    ) + "\n"
  );
}

export function writeRegistry(path: string, registry: Registry): boolean {
  const next = serializeRegistry(registry);
  if (existsSync(path) && readFileSync(path, "utf8") === next) return false;
  mkdirSync(dirname(path), { recursive: true });
  atomicWrite(path, next);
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
      ...(site.type ? { type: site.type } : {}),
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
      const fields = (["type", "file", "symbol", "kind", "message"] as const).filter((k) => old[k] !== entry[k]);
      if (fields.length > 0) changes.push({ code: site.code, change: "updated", fields });
    }
  }

  for (const [code, old] of Object.entries(prev)) {
    if (next[code]) continue;
    next[code] = { ...old, status: "retired" };
    if (old.status === "active") changes.push({ code, change: "retired" });
  }

  changes.sort((a, b) => a.code.localeCompare(b.code));
  return {
    registry: {
      ...(previous?.$schema !== undefined ? { $schema: previous.$schema } : {}),
      schemaVersion: versionFor({ schemaVersion: previous?.schemaVersion ?? BASE_VERSION, errors: next }),
      namespace,
      errors: next,
    },
    changes,
  };
}
