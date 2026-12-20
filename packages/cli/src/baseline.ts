import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { resolveInside } from "./boundary.js";
import type { LoadedConfig } from "./config.js";
import type { AmbiguousSite } from "./scan.js";
import { scanProject } from "./scan.js";
import { formatIssues, groupBy, versionProblem } from "./util.js";
import {
  checkStrictKeys,
  expectArray,
  expectEnum,
  expectNullableString,
  expectString,
  isPlainObject,
  type ValidationIssue,
  type ValidationResult,
} from "./validate.js";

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

const BASELINE_KEYS = new Set(["version", "entries"]);
const BASELINE_ENTRY_KEYS = new Set(["file", "symbol", "expression"]);
const BASELINE_VERSIONS = [1] as const;

function validateBaselineEntry(value: unknown, path: PropertyKey[], issues: ValidationIssue[]): BaselineEntry | undefined {
  if (!isPlainObject(value)) {
    issues.push({ path, message: "expected object" });
    return undefined;
  }
  const before = issues.length;
  checkStrictKeys(value, BASELINE_ENTRY_KEYS, path, issues);
  const file = expectString(value.file, [...path, "file"], issues, { minLength: 1 });
  const symbol = expectNullableString(value.symbol, [...path, "symbol"], issues);
  const expression = expectString(value.expression, [...path, "expression"], issues, { minLength: 1 });
  if (issues.length > before) return undefined;
  return { file: file!, symbol: symbol!, expression: expression! };
}

function validateBaseline(raw: unknown): ValidationResult<Baseline> {
  if (!isPlainObject(raw)) {
    return { ok: false, issues: [{ path: [], message: "expected object" }] };
  }
  const issues: ValidationIssue[] = [];
  checkStrictKeys(raw, BASELINE_KEYS, [], issues);
  const version = expectEnum(raw.version, BASELINE_VERSIONS, ["version"], issues);
  const entries = expectArray(raw.entries, ["entries"], issues, validateBaselineEntry);
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, data: { version: version!, entries: entries! } };
}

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
  const parsed = validateBaseline(raw);
  if (!parsed.ok) throw new BaselineError("Baseline is invalid", formatIssues(parsed.issues));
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

/**
 * `callsign baseline`: record every current ambiguous location, or with
 * `prune`, only drop entries that no longer match anything (never add).
 */
export async function updateBaseline(loaded: LoadedConfig, options: { prune?: boolean; dryRun?: boolean } = {}): Promise<BaselineResult> {
  const path = baselinePath(loaded);
  const previous = readBaseline(path) ?? { version: 1 as const, entries: [] };
  const scan = await scanProject(loaded, { includeSource: false });
  if (scan.problems.length > 0) {
    // A partial scan would drop entries for files that failed to parse.
    throw new BaselineError("Cannot update the baseline while files fail to parse", scan.problems.map((p) => `${p.file}: ${p.message}`));
  }
  const { covered, uncovered, stale } = compareBaseline(scan.ambiguous, previous);
  const kept = covered.map(toEntry);
  const added = options.prune ? [] : uncovered.map(toEntry);
  const next: Baseline = { version: 1, entries: sortEntries([...kept, ...added]) };
  const text = JSON.stringify(next, null, 2) + "\n";
  const changed = !existsSync(path) || readFileSync(path, "utf8") !== text;
  if (changed && !options.dryRun) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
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
