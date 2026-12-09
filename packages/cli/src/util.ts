/** Small helpers shared across the CLI modules. */

/** A path with forward slashes, as Callsign reports and stores paths. */
export function toPosix(path: string): string {
  return path.replace(/\\/g, "/");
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
export function versionProblem(raw: unknown, field: "schemaVersion" | "version", supported: number): string | null {
  const v = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>)[field] : undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v === supported) return null;
  return v > supported
    ? `${field} is ${v}, but this Callsign only reads ${supported}. The file was written by a newer Callsign: upgrade Callsign instead of editing or regenerating the file.`
    : `${field} is ${v}, which this Callsign no longer reads. Use a Callsign release that still reads it, or see docs/compatibility.md.`;
}

export function formatIssues(issues: readonly { path: readonly PropertyKey[]; message: string }[]): string[] {
  return issues.map((i) => `${i.path.map(String).join(".") || "(root)"}: ${i.message}`);
}
