import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { resolveInside } from "./boundary.js";
import { z } from "zod";
import { CODE_PATTERN } from "./ids.js";
import type { ErrorSite } from "./scan.js";

export const SCHEMA_VERSION = 1;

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

/** Load the registry. Returns null when it does not exist; throws RegistryError when corrupt. */
export function loadRegistry(path: string): Registry | null {
  if (!existsSync(path)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new RegistryError("Registry is not valid JSON", [(err as Error).message]);
  }
  const parsed = registrySchema.safeParse(raw);
  if (!parsed.success) {
    throw new RegistryError(
      "Registry failed validation",
      parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`),
    );
  }
  return parsed.data;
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

export interface Duplicate {
  code: string;
  sites: ErrorSite[];
}

export function findDuplicates(sites: ErrorSite[]): Duplicate[] {
  const byCode = new Map<string, ErrorSite[]>();
  for (const site of sites) {
    if (!site.code) continue;
    const list = byCode.get(site.code) ?? [];
    list.push(site);
    byCode.set(site.code, list);
  }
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

  const ordered = [...sites].sort((a, b) => (a.file === b.file ? a.start - b.start : a.file < b.file ? -1 : 1));
  for (const site of ordered) {
    if (!site.code || next[site.code]) continue;
    const registered = prev[site.code];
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
