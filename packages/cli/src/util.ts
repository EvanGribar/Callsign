/** Small helpers shared across the CLI modules. */
import { posix } from "node:path";

/** A path with forward slashes, as Callsign reports and stores paths. */
export function toPosix(path: string): string {
  return path.replace(/\\/g, "/");
}

/**
 * A configured relative path as a clean project-relative posix path: `./`, `//`
 * and `a/../` collapsed, so it matches git's spelling of the same file
 * (`.callsign//errors.json` and `././.callsign/errors.json` both become
 * `.callsign/errors.json`).
 */
export function normalizeRelPosix(path: string): string {
  return posix.normalize(toPosix(path)).replace(/^(\.\/)+/, "");
}

/** Group values by key, keeping the order in which keys and values first appear. */
export function groupBy<T, K>(values: Iterable<T>, keyOf: (value: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const value of values) {
    const key = keyOf(value);
    const group = groups.get(key);
    if (group) group.push(value);
    else groups.set(key, [value]);
  }
  return groups;
}

/** Source order across a project: by path, then by position in the file. */
export function compareSites(a: { file: string; start: number }, b: { file: string; start: number }): number {
  return a.file === b.file ? a.start - b.start : a.file < b.file ? -1 : 1;
}

/** `src/a.ts:12 (fn)`: a location for messages. */
export function describeSite(site: { file: string; line: number | null; symbol: string | null }): string {
  const where = site.line === null ? site.file : `${site.file}:${site.line}`;
  return site.symbol ? `${where} (${site.symbol})` : where;
}

/** One line per validation issue, e.g. `errors.APP-1: invalid identifier format`. */
/**
 * Why a file's format version is not one this CLI reads, or null when it is. A newer version is
 * not "invalid": it was written by a newer Callsign, and the fix is to upgrade, never to edit or
 * regenerate the file (see docs/compatibility.md).
 */
export function versionProblem(
  raw: unknown,
  field: "schemaVersion" | "version",
  supportedVersions: number | readonly number[],
): string | null {
  const all = typeof supportedVersions === "number" ? [supportedVersions] : supportedVersions;
  const supported = Math.max(...all);
  const v = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>)[field] : undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || all.includes(v)) return null;
  return v > supported
    ? `${field} is ${v}, but this Callsign only reads ${all.length > 1 ? `up to ${supported}` : supported}. The file was written by a newer Callsign: upgrade Callsign instead of editing or regenerating the file.`
    : `${field} is ${v}, which this Callsign no longer reads. Use a Callsign release that still reads it, or see docs/compatibility.md.`;
}

export interface FormatIssuesOptions {
  /** Valid object keys at the given issue path, used to suggest spelling fixes for unrecognized keys. */
  validKeysForPath?: (path: readonly PropertyKey[]) => readonly string[] | undefined;
}

/** Standard Levenshtein edit distance between two strings. */
export function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let curr = new Array<number>(n + 1);
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n]!;
}

/** Closest valid key for a mistyped key, or null when no candidate is close enough. */
export function closestKey(unknownKey: string, validKeys: readonly string[]): string | null {
  if (unknownKey.length === 0 || validKeys.length === 0) return null;
  const lower = unknownKey.toLowerCase();
  let best: string | null = null;
  let bestLowerDist = Number.POSITIVE_INFINITY;
  let bestExactDist = Number.POSITIVE_INFINITY;
  for (const candidate of validKeys) {
    const lowerDist = levenshtein(lower, candidate.toLowerCase());
    const maxDist = Math.min(3, Math.floor(Math.max(unknownKey.length, candidate.length) * 0.4) || 1);
    if (lowerDist > maxDist) continue;
    const exactDist = levenshtein(unknownKey, candidate);
    if (
      lowerDist < bestLowerDist ||
      (lowerDist === bestLowerDist && exactDist < bestExactDist) ||
      (lowerDist === bestLowerDist && exactDist === bestExactDist && best !== null && candidate < best)
    ) {
      best = candidate;
      bestLowerDist = lowerDist;
      bestExactDist = exactDist;
    }
  }
  return best;
}

function unrecognizedKeysHint(keys: readonly string[], validKeys: readonly string[]): string {
  if (keys.length === 0 || validKeys.length === 0) return "";
  if (keys.length === 1) {
    const match = closestKey(keys[0]!, validKeys);
    return match ? `. Did you mean "${match}"?` : `. Valid keys: ${validKeys.join(", ")}`;
  }
  const suggestions: string[] = [];
  let unmatched = false;
  for (const key of keys) {
    const match = closestKey(key, validKeys);
    if (match) suggestions.push(`"${match}" (for "${key}")`);
    else unmatched = true;
  }
  const parts: string[] = [];
  if (suggestions.length > 0) parts.push(`Did you mean ${suggestions.join(", ")}?`);
  if (unmatched) parts.push(`Valid keys: ${validKeys.join(", ")}`);
  return parts.length > 0 ? `. ${parts.join(" ")}` : "";
}

export function formatIssues(
  issues: readonly { path: readonly PropertyKey[]; message: string; code?: string }[],
  options?: FormatIssuesOptions,
): string[] {
  return issues.map((i) => {
    const loc = i.path.map(String).join(".") || "(root)";
    let hint = "";
    if (i.code === "unrecognized_keys" && options?.validKeysForPath && "keys" in i && Array.isArray(i.keys)) {
      const validKeys = options.validKeysForPath(i.path);
      if (validKeys) hint = unrecognizedKeysHint(i.keys as readonly string[], validKeys);
    }
    return `${loc}: ${i.message}${hint}`;
  });
}

/**
 * Terminal output safety: error messages and file names come from the project's source, which may be
 * untrusted (a pull request). Control characters, including the escape that starts terminal
 * control sequences, are replaced so source text cannot rewrite the screen, hide lines or set the
 * window title. Newlines and tabs stay.
 */
export function stripControls(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Replace terminal control characters to sanitize untrusted output
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "\uFFFD");
}
