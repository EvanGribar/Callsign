/**
 * `callsign recover`: rebuild the registry from every record of it that
 * survives, without losing a code.
 *
 * The registry is the one file that cannot be regenerated from source: it is
 * the memory of codes whose errors are long gone. If it is deleted, truncated,
 * corrupted or overwritten with an old version, the records still exist in git
 * (the committed registry, other branches, past commits) and in release
 * manifests. This command gathers them, keeps every code, and settles each
 * one's status from the source as it is now. It never touches source files.
 */
import { copyFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isInsideRoot, resolveInside } from "./boundary.js";
import { git } from "./changed.js";
import type { LoadedConfig } from "./config.js";
import { isValidCode } from "./ids.js";
import { readManifest } from "./manifests.js";
import {
  emptyRegistry,
  parseRegistryText,
  reconcile,
  registryPath,
  serializeRegistry,
  writeRegistry,
  type Registry,
  type RegistryChange,
  type RegistryEntry,
} from "./registry.js";
import { scanProject, type ScanProblem } from "./scan.js";
import { splitSites } from "./sites.js";
import { normalizeRelPosix } from "./util.js";

export interface RecoverOptions {
  dryRun?: boolean;
  /** Git revisions whose committed registry is authoritative for the codes it holds, in priority order. */
  from?: string[];
  /** Also read the registry at every commit that changed it. */
  history?: boolean;
  /** With `history`: how many commits to read (default 500). */
  maxCommits?: number;
}

export type SourceKind = "from" | "working-tree" | "head" | "history" | "manifest";

export interface RecoverSource {
  kind: SourceKind;
  /** The revision, commit or file this was read from. */
  ref: string;
  /** Codes the source holds. */
  codes: number;
}

export interface RecoverResult {
  dryRun: boolean;
  sources: RecoverSource[];
  /** Records that could not be used, and why. */
  skipped: { source: string; reason: string }[];
  /** Codes that are in the recovered registry but were not valid in the one on disk. */
  recovered: { code: string; status: "active" | "retired"; from: string }[];
  registry: { path: string; changed: boolean; changes: RegistryChange[]; total: number };
  /** Where an unreadable registry was copied to before being replaced, or null. */
  corruptCopy: string | null;
  problems: ScanProblem[];
  nextSteps: string[];
}

/** Candidate records for one code, best first. */
interface Candidate {
  entry: RegistryEntry;
  from: string;
}

const DEFAULT_MAX_COMMITS = 500;

function safeRef(ref: string): boolean {
  return ref.length > 0 && !ref.startsWith("-") && !/[\0\n]/.test(ref);
}

export async function recover(loaded: LoadedConfig, options: RecoverOptions = {}): Promise<RecoverResult> {
  const dryRun = options.dryRun ?? false;
  const { namespace } = loaded.config;
  const root = loaded.root;
  const regPath = registryPath(root, loaded.config.registry);
  const regRel = normalizeRelPosix(loaded.config.registry);
  const result: RecoverResult = {
    dryRun,
    sources: [],
    skipped: [],
    recovered: [],
    registry: { path: loaded.config.registry, changed: false, changes: [], total: 0 },
    corruptCopy: null,
    problems: [],
    nextSteps: [],
  };

  // A partial scan could retire codes that still exist in an unreadable file.
  const scan = await scanProject(loaded);
  if (scan.problems.length > 0) {
    result.problems = scan.problems;
    return result;
  }

  const candidates = new Map<string, Candidate[]>();
  /** A registry once written as version 2 (it held failure sites) is never written back as version 1. */
  let highestVersion: 1 | 2 = 1;
  const add = (kind: SourceKind, ref: string, registry: Registry) => {
    if (registry.namespace !== namespace) {
      result.skipped.push({ source: ref, reason: `its namespace is ${registry.namespace}, not ${namespace}` });
      return;
    }
    let n = 0;
    if (registry.schemaVersion > highestVersion) highestVersion = registry.schemaVersion;
    for (const [code, entry] of Object.entries(registry.errors)) {
      if (!isValidCode(code, namespace)) continue;
      n++;
      const list = candidates.get(code) ?? [];
      list.push({ entry, from: ref });
      candidates.set(code, list);
    }
    result.sources.push({ kind, ref, codes: n });
  };
  const addText = (kind: SourceKind, ref: string, text: string) => {
    try {
      add(kind, ref, parseRegistryText(text).registry);
    } catch (err) {
      result.skipped.push({ source: ref, reason: (err as Error).message });
    }
  };
  const show = (rev: string): string | null => {
    try {
      // `./` makes the path relative to the project root, not the repository root.
      return git(root, ["show", `${rev}:./${regRel}`]);
    } catch {
      return null;
    }
  };

  // 1. Explicit revisions: authoritative for the codes they hold.
  for (const ref of options.from ?? []) {
    if (!safeRef(ref)) {
      result.skipped.push({ source: ref, reason: "not a git revision" });
      continue;
    }
    const text = show(ref);
    if (text === null)
      result.skipped.push({ source: ref, reason: `no registry at ${regRel} in ${ref} (or ${ref} does not exist)` });
    else addText("from", ref, text);
  }

  // 2. The registry on disk, if it can be read; otherwise keep a copy of it.
  let onDisk: Registry | null = null;
  if (existsSync(regPath)) {
    const text = readFileSync(regPath, "utf8");
    try {
      const parsed = parseRegistryText(text).registry;
      if (parsed.namespace === namespace) {
        onDisk = parsed;
        add("working-tree", regRel, onDisk);
      } else {
        // Readable but not this project's: it is replaced below, so keep a copy like any other unusable registry.
        result.skipped.push({ source: regRel, reason: `its namespace is ${parsed.namespace}, not ${namespace}` });
        result.corruptCopy = `${loaded.config.registry}.corrupt`;
        const copy = resolveInside(root, result.corruptCopy, "registry backup");
        if (!dryRun) copyFileSync(regPath, copy);
      }
    } catch (err) {
      result.skipped.push({ source: regRel, reason: `unreadable: ${(err as Error).message}` });
      result.corruptCopy = `${loaded.config.registry}.corrupt`;
      const copy = resolveInside(root, result.corruptCopy, "registry backup");
      if (!dryRun) copyFileSync(regPath, copy);
    }
  }

  // 3. The committed registry.
  const head = show("HEAD");
  if (head !== null) addText("head", "HEAD", head);

  // 4. Every commit that changed it, newest first.
  if (options.history) {
    const max = Math.max(1, Math.floor(options.maxCommits ?? DEFAULT_MAX_COMMITS));
    let commits: string[] = [];
    try {
      commits = git(root, ["log", "--format=%H", "-n", String(max), "--", `./${regRel}`])
        .split("\n")
        .filter((h) => /^[0-9a-f]{40,64}$/.test(h));
    } catch {
      result.skipped.push({ source: "git history", reason: "git log failed (not a git repository?)" });
    }
    for (const commit of commits) {
      const text = show(commit);
      if (text !== null) addText("history", commit.slice(0, 12), text);
    }
  }

  // 5. Release manifests: codes and locations as shipped.
  for (const file of manifestFiles(root)) {
    try {
      if (!isInsideRoot(root, join(root, file))) throw new Error("resolves outside the project root");
      const m = readManifest(join(root, file), root);
      if (m.namespace !== namespace) throw new Error(`its namespace is ${m.namespace}, not ${namespace}`);
      const registry = emptyRegistry(namespace);
      for (const [code, e] of Object.entries(m.errors)) {
        registry.errors[code] = {
          status: "active",
          ...(e.type ? { type: e.type } : {}),
          file: e.file,
          symbol: e.symbol,
          kind: e.kind,
          message: e.message,
        };
        if (e.type) registry.schemaVersion = 2;
      }
      add("manifest", file, registry);
    } catch (err) {
      result.skipped.push({ source: file, reason: (err as Error).message });
    }
  }

  // Merge: for each code, the first (best) record. Whatever the status, the source decides it below.
  const merged = emptyRegistry(namespace);
  merged.schemaVersion = highestVersion;
  for (const [code, list] of candidates) merged.errors[code] = list[0]!.entry;

  const { valid } = splitSites(scan, namespace);
  const { registry, changes } = reconcile(namespace, valid, merged);
  // Report against what is on disk: that is the file being rewritten. (`changes` alone is relative to the
  // merged records, so it misses a restored record that only differs from the file's.)
  result.registry.changes = onDisk ? diffRegistries(onDisk, registry) : changes;
  result.registry.total = Object.keys(registry.errors).length;
  for (const code of Object.keys(registry.errors).sort()) {
    if (onDisk?.errors[code] && JSON.stringify(onDisk.errors[code]) === JSON.stringify(registry.errors[code])) continue;
    result.recovered.push({
      code,
      status: registry.errors[code]!.status,
      from: candidates.get(code)?.[0]?.from ?? "source",
    });
  }
  const before = onDisk ? serializeRegistry(onDisk) : null;
  result.registry.changed = before !== serializeRegistry(registry);
  if (!dryRun) writeRegistry(regPath, registry);

  result.nextSteps.push(
    "Run `callsign check --json`: it also reports errors that still have no code (fix with `callsign generate`).",
  );
  if (result.corruptCopy)
    result.nextSteps.push(
      `The unreadable registry was kept as ${result.corruptCopy}; delete it once you have confirmed the recovery.`,
    );
  if (!options.history && result.recovered.length === 0 && result.sources.length <= 1) {
    result.nextSteps.push(
      "Nothing else was found. If codes are still missing, try `callsign recover --history` (reads every commit that changed the registry) or `--from <branch>`.",
    );
  }
  return result;
}

/** What changed from one registry to the next, by code. */
function diffRegistries(from: Registry, to: Registry): RegistryChange[] {
  const changes: RegistryChange[] = [];
  for (const [code, entry] of Object.entries(to.errors)) {
    const old = from.errors[code];
    if (!old) changes.push({ code, change: "added" });
    else if (old.status !== entry.status)
      changes.push({ code, change: entry.status === "retired" ? "retired" : "reactivated" });
    else {
      const fields = (["type", "file", "symbol", "kind", "message"] as const).filter((k) => old[k] !== entry[k]);
      if (fields.length > 0) changes.push({ code, change: "updated", fields });
    }
  }
  changes.sort((a, b) => a.code.localeCompare(b.code));
  return changes;
}

const SEMVER = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/;

/** Newest release first: by version when both names carry one, otherwise by modification time. */
function compareManifests(root: string, a: string, b: string): number {
  const va = SEMVER.exec(a);
  const vb = SEMVER.exec(b);
  if (va && vb) {
    for (let i = 1; i <= 3; i++) {
      const d = Number(vb[i]) - Number(va[i]);
      if (d !== 0) return d;
    }
    // A release outranks its own pre-releases.
    if (!va[4] !== !vb[4]) return va[4] ? 1 : -1;
  } else if (va || vb) {
    return va ? -1 : 1;
  }
  const d = mtime(join(root, b)) - mtime(join(root, a));
  return d !== 0 ? d : a.localeCompare(b);
}

function mtime(file: string): number {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** Release manifests in the usual places, as paths relative to the project root, newest release first. */
function manifestFiles(root: string): string[] {
  const out: string[] = [];
  const top = readdirSafe(root).filter((f) => /^callsign-manifest-.+\.json$/.test(f));
  out.push(...top);
  for (const f of readdirSafe(join(root, ".callsign", "manifests")))
    if (f.endsWith(".json")) out.push(`.callsign/manifests/${f}`);
  return out.sort((a, b) => compareManifests(root, a, b));
}

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
