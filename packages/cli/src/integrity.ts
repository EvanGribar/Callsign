/**
 * Registry integrity: protect the history of identifiers.
 *
 * The registry is the record of every code Callsign ever issued. These checks
 * find the ways that record, or the promise that a code means one error,
 * gets broken:
 *
 * - a retired code appears on an unrelated error (`retired-code-reused`);
 * - compared with the base branch, a code vanished from the registry
 *   (`registry-code-removed`), a retired record was rewritten
 *   (`registry-history-modified`), or an error's code was swapped for a new one
 *   (`identifier-changed`).
 *
 * Nothing here touches files. Base comparisons only read the registry as it
 * was committed at the base revision.
 */
import { git } from "./changed.js";
import type { LoadedConfig } from "./config.js";
import { isSameError, parseRegistryText, type Location, type Registry, type RegistryEntry } from "./registry.js";
import type { ErrorSite } from "./scan-types.js";
import { normalizeRelPosix } from "./util.js";

/** A retired code that source uses for a different error. */
export interface Reuse {
  site: ErrorSite;
  retired: RegistryEntry;
}

/** Sites whose code is retired in `history` (the registry, plus the base registry) and which are not the same error. */
export function findReuses(sites: ErrorSite[], history: ReadonlyMap<string, RegistryEntry>): Reuse[] {
  const out: Reuse[] = [];
  for (const site of sites) {
    const retired = history.get(site.code!);
    if (retired && !isSameError(site, retired)) out.push({ site, retired });
  }
  return out;
}

/** Retired records. Where both registries have one, the base's wins: it is the older record. */
export function retiredHistory(...registries: (Registry | null)[]): Map<string, RegistryEntry> {
  const out = new Map<string, RegistryEntry>();
  for (const registry of registries) {
    for (const [code, entry] of Object.entries(registry?.errors ?? {})) {
      if (entry.status === "retired" && !out.has(code)) out.set(code, entry);
    }
  }
  return out;
}

// ---------------------------------------------------------------- the base registry

export type BaseRegistry =
  { ok: true; base: string; commit: string; registry: Registry | null } | { ok: false; base: string; reason: string };

/**
 * The registry as committed at the point where HEAD branched off `base`
 * (the merge base, like `check --changed`). Never throws: when git cannot
 * answer, it says why. `registry: null` means the registry did not exist there.
 */
export function readBaseRegistry(loaded: LoadedConfig, base: string): BaseRegistry {
  const root = loaded.root;
  if (base.length === 0 || base.startsWith("-")) return { ok: false, base, reason: `"${base}" is not a git revision` };
  try {
    git(root, ["rev-parse", "--is-inside-work-tree"]);
  } catch {
    return { ok: false, base, reason: "this is not a git repository (or git is not installed)" };
  }
  let commit: string;
  try {
    commit = git(root, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]).trim();
  } catch {
    return {
      ok: false,
      base,
      reason: `git revision ${base} was not found (in CI, fetch the base branch with full history: actions/checkout with fetch-depth: 0)`,
    };
  }
  try {
    commit = git(root, ["merge-base", commit, "HEAD"]).trim();
  } catch {
    return {
      ok: false,
      base,
      reason: `${base} has no common ancestor with HEAD (a shallow clone? use fetch-depth: 0)`,
    };
  }
  const path = normalizeRelPosix(loaded.config.registry);
  let text: string;
  try {
    // `./` makes the path relative to the project root, not the repository root.
    text = git(root, ["show", `${commit}:./${path}`]);
  } catch {
    return { ok: true, base, commit, registry: null };
  }
  try {
    return { ok: true, base, commit, registry: parseRegistryText(text).registry };
  } catch (err) {
    return {
      ok: false,
      base,
      reason: `the registry at ${base} (${path}) could not be read: ${(err as Error).message}`,
    };
  }
}

// ---------------------------------------------------------------- comparing with the base

export interface BaseFinding {
  type: "registry-code-removed" | "registry-history-modified" | "identifier-changed";
  message: string;
  /** For identifier-changed: the new code's site. */
  site?: ErrorSite;
  code?: string;
}

/** Most codes listed individually per finding type; the rest are summed up in one finding. */
const LIST_LIMIT = 20;

const FIELDS = ["type", "file", "symbol", "kind", "message"] as const;

function key(e: Location): string {
  return JSON.stringify([e.file, e.symbol, e.kind, e.message]);
}

function capped(codes: string[], make: (code: string) => BaseFinding, more: (n: number) => BaseFinding): BaseFinding[] {
  const out = codes.slice(0, LIST_LIMIT).map(make);
  if (codes.length > LIST_LIMIT) out.push(more(codes.length - LIST_LIMIT));
  return out;
}

/**
 * What changed in the registry history since `base`, and whether source swapped
 * a code. `sites` are the identified error locations in source; they are
 * only used when the scan was complete (`complete`).
 */
export function compareWithBase(
  base: Registry,
  current: Registry | null,
  sites: ErrorSite[],
  complete: boolean,
  namespace: string,
  allowIdentifierChanges: boolean,
): BaseFinding[] {
  const findings: BaseFinding[] = [];
  if (base.namespace !== namespace) {
    return [
      {
        type: "registry-history-modified",
        message: `The namespace changed from ${base.namespace} (at the base) to ${namespace}. Every code issued so far starts with ${base.namespace}-, so changing it abandons them all`,
      },
    ];
  }

  if (current && base.schemaVersion > current.schemaVersion) {
    findings.push({
      type: "registry-history-modified",
      message: `The registry's schemaVersion went from ${base.schemaVersion} (at the base) to ${current.schemaVersion}. A registry that held failure sites stays at version ${base.schemaVersion}, even after they are retired`,
    });
  }

  const now = current?.errors ?? {};
  const removed = Object.keys(base.errors)
    .filter((c) => !(c in now))
    .sort();
  findings.push(
    ...capped(
      removed,
      (code) => ({
        type: "registry-code-removed",
        code,
        message: `${code} is in the registry at the base (${base.errors[code]!.status}, ${base.errors[code]!.file}) but missing now. Codes are never deleted, only retired`,
      }),
      (n) => ({
        type: "registry-code-removed",
        message: `${n} more codes are missing from the registry compared with the base`,
      }),
    ),
  );

  const rewritten = Object.entries(base.errors)
    .filter(
      ([code, was]) =>
        was.status === "retired" && now[code]?.status === "retired" && FIELDS.some((f) => now[code]![f] !== was[f]),
    )
    .map(([code]) => code)
    .sort();
  findings.push(
    ...capped(
      rewritten,
      (code) => ({
        type: "registry-history-modified",
        code,
        message: `The retired record of ${code} was changed since the base; retired records are history and never edited`,
      }),
      (n) => ({ type: "registry-history-modified", message: `${n} more retired records were changed since the base` }),
    ),
  );

  // A swapped code: a code that was active at the base is no longer in source, and a
  // brand-new code sits on an error that looks exactly like the one it recorded.
  if (complete && !allowIdentifierChanges) {
    const inSource = new Set(sites.map((s) => s.code!));
    const gone = new Map<string, string[]>();
    for (const [code, entry] of Object.entries(base.errors)) {
      if (entry.status !== "active" || inSource.has(code)) continue;
      const list = gone.get(key(entry)) ?? [];
      list.push(code);
      gone.set(key(entry), list);
    }
    const fresh = new Map<string, ErrorSite[]>();
    for (const site of sites) {
      if (site.code! in base.errors) continue;
      const list = fresh.get(key(site)) ?? [];
      list.push(site);
      fresh.set(key(site), list);
    }
    for (const [k, codes] of gone) {
      const added = fresh.get(k);
      // One-to-one only: with several candidates there is no telling which one replaced which.
      if (codes.length !== 1 || added?.length !== 1) continue;
      const site = added[0]!;
      findings.push({
        type: "identifier-changed",
        code: site.code!,
        site,
        message: `${site.code} replaces ${codes[0]} on the same error (${site.file}${site.symbol ? `, ${site.symbol}` : ""}). An error keeps its code for life; ${codes[0]} was active at the base`,
      });
    }
  }
  return findings;
}
