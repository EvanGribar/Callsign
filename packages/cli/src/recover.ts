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
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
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
import { detectCliRunner, formatCliCommand } from "./runner.js";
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

export interface RecoverFailure {
  source: string;
  reason: string;
}

export interface RecoverResult {
  dryRun: boolean;
  sources: RecoverSource[];
  /** Records that could not be used, and why. */
  skipped: { source: string; reason: string }[];
  /** Explicit recovery sources (`--from` or `--history`) that failed to load. */
  failures: RecoverFailure[];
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
  const { runner } = detectCliRunner(root);
  const result: RecoverResult = {
    dryRun,
    sources: [],
    skipped: [],
    failures: [],
    recovered: [],
    registry: { path: loaded.config.registry, changed: false, changes: [], total: 0 },
    corruptCopy: null,
    problems: [],
    nextSteps: [],
  };

  // A partial scan could retire codes that still exist in an unreadable file.
  const scan = await scanProject(loaded, { includeSource: false });
  if (scan.problems.length > 0) {
    result.problems = scan.problems;
    return result;
  }

  const candidates = new Map<string, Candidate>();
  /** A registry once written as version 2 (it held failure sites) is never written back as version 1. */
  let highestVersion: 1 | 2 = 1;
  const ingestRegistry = (
    ref: string,
    registry: Registry,
  ): { ok: true; codes: number } | { ok: false; reason: string } => {
    if (registry.namespace !== namespace) {
      return { ok: false, reason: `its namespace is ${registry.namespace}, not ${namespace}` };
    }
    let n = 0;
    if (registry.schemaVersion > highestVersion) highestVersion = registry.schemaVersion;
    for (const [code, entry] of Object.entries(registry.errors)) {
      if (!isValidCode(code, namespace)) continue;
      n++;
      if (!candidates.has(code)) candidates.set(code, { entry, from: ref });
    }
    return { ok: true, codes: n };
  };
  const add = (kind: SourceKind, ref: string, registry: Registry): boolean => {
    const outcome = ingestRegistry(ref, registry);
    if (!outcome.ok) {
      result.skipped.push({ source: ref, reason: outcome.reason });
      if (kind === "from") result.failures.push({ source: ref, reason: outcome.reason });
      return false;
    }
    result.sources.push({ kind, ref, codes: outcome.codes });
    return true;
  };
  const addText = (kind: SourceKind, ref: string, text: string): boolean => {
    try {
      return add(kind, ref, parseRegistryText(text).registry);
    } catch (err) {
      const reason = (err as Error).message;
      result.skipped.push({ source: ref, reason });
      if (kind === "from") result.failures.push({ source: ref, reason });
      return false;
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
      const entry = { source: ref, reason: "not a git revision" };
      result.skipped.push(entry);
      result.failures.push(entry);
      continue;
    }
    const text = show(ref);
    if (text === null) {
      const entry = { source: ref, reason: `no registry at ${regRel} in ${ref} (or ${ref} does not exist)` };
      result.skipped.push(entry);
      result.failures.push(entry);
    } else {
      addText("from", ref, text);
    }
  }

  // 2. The registry on disk, if it can be read; otherwise plan a backup copy before replacing it.
  let onDisk: Registry | null = null;
  let pendingCorruptCopy: { rel: string; dest: string } | null = null;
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
        const rel = `${loaded.config.registry}.corrupt`;
        pendingCorruptCopy = { rel, dest: resolveInside(root, rel, "registry backup") };
      }
    } catch (err) {
      result.skipped.push({ source: regRel, reason: `unreadable: ${(err as Error).message}` });
      const rel = `${loaded.config.registry}.corrupt`;
      pendingCorruptCopy = { rel, dest: resolveInside(root, rel, "registry backup") };
    }
  }

  // 3. The committed registry.
  const head = show("HEAD");
  if (head !== null) addText("head", "HEAD", head);

  // 4. Every commit that changed it, newest first.
  if (options.history) {
    const max = Math.max(1, Math.floor(options.maxCommits ?? DEFAULT_MAX_COMMITS));
    let historyCommits: HistoryCommit[] = [];
    try {
      historyCommits = readHistoryCommits(root, regRel, max);
    } catch {
      const entry = { source: "git history", reason: "git log failed (not a git repository?)" };
      result.skipped.push(entry);
      result.failures.push(entry);
    }
    if (historyCommits.length > 0) {
      const uniqueSpecs: string[] = [];
      const firstRefBySpec = new Map<string, string>();
      for (const entry of historyCommits) {
        if (entry.spec === null || firstRefBySpec.has(entry.spec)) continue;
        firstRefBySpec.set(entry.spec, entry.commit.slice(0, 12));
        uniqueSpecs.push(entry.spec);
      }
      if (uniqueSpecs.length > 0) {
        const summaries = new Map<
          string,
          { ok: true; codes: number } | { ok: false; reason: string } | { missing: true }
        >();
        try {
          await streamCatFileBatch(root, uniqueSpecs, (spec, text) => {
            if (text === null) {
              summaries.set(spec, { missing: true });
              return;
            }
            try {
              summaries.set(spec, ingestRegistry(firstRefBySpec.get(spec)!, parseRegistryText(text).registry));
            } catch (err) {
              summaries.set(spec, { ok: false, reason: (err as Error).message });
            }
          });
        } catch (err) {
          const entry = { source: "git history", reason: (err as Error).message };
          result.skipped.push(entry);
          result.failures.push(entry);
        }
        for (const entry of historyCommits) {
          if (entry.spec === null) continue;
          const summary = summaries.get(entry.spec);
          if (!summary || "missing" in summary) continue;
          const ref = entry.commit.slice(0, 12);
          if (summary.ok) result.sources.push({ kind: "history", ref, codes: summary.codes });
          else result.skipped.push({ source: ref, reason: summary.reason });
        }
      }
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
  for (const [code, candidate] of candidates) merged.errors[code] = candidate.entry;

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
      from: candidates.get(code)?.from ?? "source",
    });
  }
  const before = onDisk ? serializeRegistry(onDisk) : null;
  if (result.failures.length > 0) {
    result.registry.changed = false;
    return result;
  }
  if (pendingCorruptCopy) {
    result.corruptCopy = pendingCorruptCopy.rel;
    if (!dryRun) copyFileSync(regPath, pendingCorruptCopy.dest);
  }
  result.registry.changed = before !== serializeRegistry(registry);
  if (!dryRun) writeRegistry(regPath, registry);

  result.nextSteps.push(
    `Run \`${formatCliCommand(runner, "check")}\`: it also reports errors that still have no code (fix with \`${formatCliCommand(runner, "generate")}\`).`,
  );
  if (result.corruptCopy)
    result.nextSteps.push(
      `The unreadable registry was kept as ${result.corruptCopy}; delete it once you have confirmed the recovery.`,
    );
  if (!options.history && result.recovered.length === 0 && result.sources.length <= 1) {
    result.nextSteps.push(
      `Nothing else was found. If codes are still missing, try \`${formatCliCommand(runner, "recover --history")}\` (reads every commit that changed the registry) or \`--from <branch>\`.`,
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
const NUMERIC_ID = /^\d+$/;

function stripJsonSuffix(file: string): string {
  return file.endsWith(".json") ? file.slice(0, -5) : file;
}

/** SemVer 2.0.0 pre-release precedence (ascending: negative if `a < b`, positive if `a > b`). */
function comparePrerelease(a: string, b: string): number {
  const aParts = a.split(".");
  const bParts = b.split(".");
  const len = Math.min(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    const pa = aParts[i]!;
    const pb = bParts[i]!;
    if (pa === pb) continue;
    const aNum = NUMERIC_ID.test(pa);
    const bNum = NUMERIC_ID.test(pb);
    if (aNum && bNum) {
      const na = BigInt(pa);
      const nb = BigInt(pb);
      if (na !== nb) return na < nb ? -1 : 1;
      continue;
    }
    if (aNum !== bNum) return aNum ? -1 : 1;
    return pa < pb ? -1 : 1;
  }
  return aParts.length - bParts.length;
}

/** Newest release first: by SemVer (including pre-release precedence), breaking ties deterministically by UTF-16 path order. */
function compareManifests(a: string, b: string): number {
  const va = SEMVER.exec(stripJsonSuffix(a));
  const vb = SEMVER.exec(stripJsonSuffix(b));
  if (va && vb) {
    for (let i = 1; i <= 3; i++) {
      const d = Number(vb[i]) - Number(va[i]);
      if (d !== 0) return d;
    }
    // A release outranks its own pre-releases.
    if (!va[4] !== !vb[4]) return va[4] ? 1 : -1;
    if (va[4] && vb[4]) {
      const d = comparePrerelease(vb[4], va[4]);
      if (d !== 0) return d;
    }
  } else if (va || vb) {
    return va ? -1 : 1;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Release manifests in the usual places, as paths relative to the project root, newest release first. */
function manifestFiles(root: string): string[] {
  const out: string[] = [];
  const top = readdirSafe(root).filter((f) => /^callsign-manifest-.+\.json$/.test(f));
  out.push(...top);
  for (const f of readdirSafe(join(root, ".callsign", "manifests")))
    if (f.endsWith(".json")) out.push(`.callsign/manifests/${f}`);
  return out.sort(compareManifests);
}

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

interface HistoryCommit {
  commit: string;
  /** Blob OID (or `<commit>:./<regRel>` fallback), or null when the registry was deleted in this commit. */
  spec: string | null;
}

const OID_RE = /^[0-9a-f]{40,64}$/;
const ZERO_OID_RE = /^0+$/;
const BATCH_HEADER_RE = /^([0-9a-f]{40,64}) (\S+) (\d+)$/;

/**
 * Collect up to `max` historical commits that touched `./${regRel}` along with the
 * registry blob OID at each commit in a single `git log` invocation.
 */
function readHistoryCommits(root: string, regRel: string, max: number): HistoryCommit[] {
  const out = git(root, [
    "log",
    "--format=%H",
    "--raw",
    "--no-abbrev",
    "--no-renames",
    "--cc",
    "-n",
    String(max),
    "--",
    `./${regRel}`,
  ]);
  const entries: { commit: string; spec: string | null | undefined }[] = [];
  let current: { commit: string; spec: string | null | undefined } | null = null;
  for (const rawLine of out.split(/\r?\n/)) {
    if (OID_RE.test(rawLine)) {
      current = { commit: rawLine, spec: undefined };
      entries.push(current);
      continue;
    }
    if (!current || current.spec !== undefined || !rawLine.startsWith(":")) continue;
    const tab = rawLine.indexOf("\t");
    if (tab === -1) continue;
    const tokens = rawLine.slice(0, tab).split(" ");
    const dstOid = tokens[tokens.length - 2];
    if (dstOid && OID_RE.test(dstOid)) {
      current.spec = ZERO_OID_RE.test(dstOid) ? null : dstOid;
    }
  }
  return entries.map((e) => ({
    commit: e.commit,
    spec: e.spec === undefined ? `${e.commit}:./${regRel}` : e.spec,
  }));
}

/**
 * Stream git objects for `specs` through a single asynchronous `git cat-file --batch`
 * process, parsing `<oid> <type> <size>` headers and exact byte payloads incrementally
 * so peak memory stays bounded to a single blob.
 */
function streamCatFileBatch(
  root: string,
  specs: string[],
  onObject: (spec: string, text: string | null) => void,
): Promise<void> {
  if (specs.length === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["cat-file", "--batch"], { cwd: root, stdio: ["pipe", "pipe", "pipe"] });
    let settled = false;
    let specIndex = 0;
    let state: "header" | "payload" | "trailing-lf" = "header";
    let headerChunks: Buffer[] = [];
    let payloadChunks: Buffer[] = [];
    let expectedSize = 0;
    let remaining = 0;
    let currentType = "";
    let currentSpec = "";
    let stderrText = "";

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      child.stdin.destroy();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      reject(err);
    };

    const emitObject = (spec: string, text: string | null) => {
      try {
        onObject(spec, text);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    };

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrText.length < 4096) stderrText += chunk.toString("utf8").slice(0, 4096 - stderrText.length);
    });

    child.stdout.on("data", (chunk: Buffer) => {
      let offset = 0;
      while (offset < chunk.length && !settled) {
        if (state === "header") {
          const nl = chunk.indexOf(0x0a, offset);
          if (nl === -1) {
            headerChunks.push(chunk.subarray(offset));
            offset = chunk.length;
            break;
          }
          let headerLine: string;
          if (headerChunks.length > 0) {
            headerChunks.push(chunk.subarray(offset, nl));
            headerLine = Buffer.concat(headerChunks).toString("utf8");
            headerChunks = [];
          } else {
            headerLine = chunk.subarray(offset, nl).toString("utf8");
          }
          offset = nl + 1;
          if (headerLine.endsWith("\r")) headerLine = headerLine.slice(0, -1);

          const spec = specs[specIndex++];
          if (spec === undefined) {
            fail(new Error("unexpected extra output from git cat-file --batch"));
            return;
          }
          const match = BATCH_HEADER_RE.exec(headerLine);
          if (!match) {
            emitObject(spec, null);
            continue;
          }
          currentSpec = spec;
          currentType = match[2]!;
          expectedSize = Number(match[3]!);
          remaining = expectedSize;
          if (expectedSize === 0) {
            emitObject(currentSpec, currentType === "blob" ? "" : null);
            state = "trailing-lf";
          } else {
            payloadChunks = [];
            state = "payload";
          }
        } else if (state === "payload") {
          const take = Math.min(remaining, chunk.length - offset);
          payloadChunks.push(chunk.subarray(offset, offset + take));
          offset += take;
          remaining -= take;
          if (remaining === 0) {
            const buf = payloadChunks.length === 1 ? payloadChunks[0]! : Buffer.concat(payloadChunks, expectedSize);
            payloadChunks = [];
            emitObject(currentSpec, currentType === "blob" ? buf.toString("utf8") : null);
            state = "trailing-lf";
          }
        } else {
          // Consume the single LF terminator after the payload.
          offset += 1;
          state = "header";
        }
      }
    });

    // Ignore EPIPE on stdin if git exits early; `close` / `error` reports the root cause.
    child.stdin.on("error", () => {});
    child.on("error", (err) => fail(err));
    child.on("close", (code, signal) => {
      if (settled) return;
      if (code !== 0 || signal !== null) {
        const detail = stderrText.trim();
        fail(new Error(`git cat-file --batch failed (${signal ?? `exit ${code}`})${detail ? `: ${detail}` : ""}`));
        return;
      }
      if (specIndex !== specs.length || state !== "header") {
        fail(new Error(`git cat-file --batch truncated output (${specIndex}/${specs.length} objects)`));
        return;
      }
      settled = true;
      resolve();
    });

    // Feed stdin concurrently with stdout consumption, respecting backpressure so large histories never deadlock.
    const CHUNK_SPECS = 256;
    let writeIndex = 0;
    const writeNext = () => {
      while (writeIndex < specs.length && !settled && !child.stdin.destroyed) {
        const end = Math.min(writeIndex + CHUNK_SPECS, specs.length);
        const batch = `${specs.slice(writeIndex, end).join("\n")}\n`;
        writeIndex = end;
        if (!child.stdin.write(batch)) {
          child.stdin.once("drain", writeNext);
          return;
        }
      }
      if (!settled && !child.stdin.destroyed) child.stdin.end();
    };
    writeNext();
  });
}
