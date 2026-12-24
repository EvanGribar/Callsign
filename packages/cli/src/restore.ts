import type { Registry } from "./registry.js";
import type { ErrorSite } from "./scan-types.js";

/**
 * Errors that lost their code in an edit, typically a rewrite that dropped the `identify()` wrapper
 * (or the code from a `callsign:failure` comment), and the code each one should get back.
 *
 * A code is returned to an error only when the registry still records the code as active, the code
 * is nowhere in source, and the uncoded error matches the record exactly: same type, file, function,
 * error class and message. The match must be one to one, and the message must be written out in
 * full: without it two different errors in one function look the same, so a new code is safer.
 * `sites` must be every error location in the project, identified or not.
 */
export function restorableCodes(registry: Registry | null, sites: readonly ErrorSite[]): Map<ErrorSite, string> {
  const out = new Map<ErrorSite, string>();
  if (!registry) return out;
  const key = (e: { type?: string; file: string; symbol: string | null; kind: string | null; message: string | null }) =>
    JSON.stringify([e.type ?? null, e.file, e.symbol, e.kind, e.message]);

  const present = new Set<string>();
  const uncoded = new Map<string, ErrorSite[]>();
  for (const site of sites) {
    if (site.code !== null) present.add(site.code);
    else {
      const k = key(site);
      uncoded.set(k, [...(uncoded.get(k) ?? []), site]);
    }
  }

  const lost = new Map<string, string[]>();
  for (const [code, entry] of Object.entries(registry.errors)) {
    if (entry.status !== "active" || entry.message === null || present.has(code)) continue;
    const k = key(entry);
    lost.set(k, [...(lost.get(k) ?? []), code]);
  }

  for (const [k, codes] of lost) {
    const candidates = uncoded.get(k);
    if (codes.length === 1 && candidates?.length === 1) out.set(candidates[0]!, codes[0]!);
  }
  return out;
}
