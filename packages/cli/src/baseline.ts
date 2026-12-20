import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { resolveInside } from "./boundary.js";
import type { LoadedConfig } from "./config.js";
import type { AmbiguousSite, ScanResult } from "./scan.js";
import { scanProject } from "./scan.js";
import { formatIssues, groupBy, versionProblem } from "./util.js";

/**
 * The baseline: ambiguous locations that existed when a project adopted
 * baseline enforcement. `check` in baseline mode lets these pass and fails on
 * any new one. Like the registry, entries have no line numbers: a location is
 * matched by file, enclosing function and expression text, so edits elsewhere
 * in the file do not invalidate it.
 */
export interface BaselineEntry {
  file: string;
  symbol: string | null;
  expression: string;
}

export interface Baseline {
  version: 1;
  entries: BaselineEntry[];
}

const baselineSchema = z.strictObject({
  version: z.literal(1),
  entries: z.array(
    z.strictObject({ file: z.string().min(1), symbol: z.string().nullable(), expression: z.string().min(1) }),
  ),
});

export class BaselineError extends Error {
  constructor(
    message: string,
    readonly details: string[] = [],
  ) {
    super(message);
    this.name = "BaselineError";
  }
}

export function baselinePath(loaded: LoadedConfig): string {
  return resolveInside(loaded.root, loaded.config.baseline, "baseline");
}

/** The baseline, or null when the file does not exist. Throws BaselineError when it is unreadable. */
export function readBaseline(path: string): Baseline | null {
  if (!existsSync(path)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new BaselineError("Baseline is not valid JSON", [(err as Error).message]);
  }
  const stale = versionProblem(raw, "version", 1);
  if (stale) throw new BaselineError("Baseline has an unsupported format version", [stale]);
  const parsed = baselineSchema.safeParse(raw);
  if (!parsed.success) throw new BaselineError("Baseline is invalid", formatIssues(parsed.error.issues));
  return parsed.data;
}

function keyOf(e: { file: string; symbol: string | null; expression: string }): string {
  return JSON.stringify([e.file, e.symbol, e.expression.replace(/\s+/g, " ")]);
}

function toEntry(a: AmbiguousSite): BaselineEntry {
  return { file: a.file, symbol: a.symbol, expression: a.expression.replace(/\s+/g, " ") };
}

function sortEntries(entries: BaselineEntry[]): BaselineEntry[] {
  return [...entries].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0));
}

/**
 * Match ambiguous locations against the baseline. Identical entries count:
 * two baselined copies of the same expression in one function cover two
 * locations, not three.
 */
export function compareBaseline(
  ambiguous: AmbiguousSite[],
  baseline: Baseline,
): { covered: AmbiguousSite[]; uncovered: AmbiguousSite[]; stale: BaselineEntry[] } {
  const remaining = groupBy(baseline.entries, keyOf);
  const covered: AmbiguousSite[] = [];
  const uncovered: AmbiguousSite[] = [];
  for (const a of ambiguous) {
    const left = remaining.get(keyOf(a));
    if (left && left.length > 0) {
      left.pop();
      covered.push(a);
    } else uncovered.push(a);
  }
  return { covered, uncovered, stale: [...remaining.values()].flat() };
}

export interface BaselineResult {
  file: string;
  /** Whether the file was (or, with dryRun, would be) written. */
  changed: boolean;
  dryRun: boolean;
  prune: boolean;
  entries: number;
  added: BaselineEntry[];
  removed: BaselineEntry[];
}

export interface PreparedBaseline {
  path: string;
  existing: Baseline | null;
  scan: ScanResult | null;
}

/**
 * Validate a project's baseline file and source parseability before writing.
 * With `prune`, a missing baseline file requires no scan and will not be created.
 */
export async function prepareBaseline(
  loaded: LoadedConfig,
  options: { prune?: boolean } = {},
): Promise<PreparedBaseline> {
  const path = baselinePath(loaded);
  const existing = readBaseline(path);
  if (options.prune && existing === null) return { path, existing: null, scan: null };
  const scan = await scanProject(loaded, { includeSource: false });
  if (scan.problems.length > 0) {
    // A partial scan would drop entries for files that failed to parse.
    throw new BaselineError(
      "Cannot update the baseline while files fail to parse",
      scan.problems.map((p) => `${p.file}: ${p.message}`),
    );
  }
  return { path, existing, scan };
}

/** Apply a pre-validated baseline update without re-reading or re-scanning the project. */
export function applyBaseline(
  loaded: LoadedConfig,
  options: { prune?: boolean; dryRun?: boolean },
  prepared: PreparedBaseline,
): BaselineResult {
  if (options.prune && prepared.existing === null) {
    return {
      file: loaded.config.baseline,
      changed: false,
      dryRun: Boolean(options.dryRun),
      prune: true,
      entries: 0,
      added: [],
      removed: [],
    };
  }
  const previous = prepared.existing ?? { version: 1 as const, entries: [] };
  const { covered, uncovered, stale } = compareBaseline(prepared.scan!.ambiguous, previous);
  const kept = covered.map(toEntry);
  const added = options.prune ? [] : uncovered.map(toEntry);
  const next: Baseline = { version: 1, entries: sortEntries([...kept, ...added]) };
  const text = JSON.stringify(next, null, 2) + "\n";
  const changed = !existsSync(prepared.path) || readFileSync(prepared.path, "utf8") !== text;
  if (changed && !options.dryRun) {
    mkdirSync(dirname(prepared.path), { recursive: true });
    writeFileSync(prepared.path, text);
  }
  return {
    file: loaded.config.baseline,
    changed,
    dryRun: Boolean(options.dryRun),
    prune: Boolean(options.prune),
    entries: next.entries.length,
    added: sortEntries(added),
    removed: sortEntries(stale),
  };
}

/**
 * `callsign baseline`: record every current ambiguous location, or with
 * `prune`, only drop entries that no longer match anything (never add).
 */
export async function updateBaseline(
  loaded: LoadedConfig,
  options: { prune?: boolean; dryRun?: boolean } = {},
): Promise<BaselineResult> {
  const prepared = await prepareBaseline(loaded, options);
  return applyBaseline(loaded, options, prepared);
}
