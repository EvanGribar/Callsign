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

export function formatIssues(issues: readonly { path: readonly PropertyKey[]; message: string }[]): string[] {
  return issues.map((i) => `${i.path.map(String).join(".") || "(root)"}: ${i.message}`);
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
