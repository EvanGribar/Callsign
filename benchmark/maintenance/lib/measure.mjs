// Measures a project against the ground truth. The same measurement applies to every profile:
// it reads the source with the benchmark's own scanner and compares it, and the registry or
// catalog, with the truth. Nothing here asks Callsign or the lint whether things are fine.
import { readCatalog, readRegistry, scanSites } from "./workspace.mjs";

const FIELDS = ["file", "symbol", "message"];

/** Maps each present truth entry to its site in source. Throws if the harness itself is off. */
export function mapSites(truth, sites) {
  const map = new Map();
  const used = new Set();
  for (const e of truth.present()) {
    const hits = sites.filter((s) => s.file === e.file && s.symbol === e.symbol && s.message === e.message);
    if (hits.length !== 1) throw new Error(`harness: truth ${e.id} ${e.file} ${e.symbol} "${e.message}" matches ${hits.length} sites`);
    map.set(e.id, hits[0]);
    used.add(hits[0]);
  }
  const extra = sites.filter((s) => !used.has(s));
  if (extra.length) throw new Error(`harness: sites not in truth: ${JSON.stringify(extra)}`);
  return map;
}

export function entriesOf(ws, form) {
  return form === "callsign" ? readRegistry(ws) : readCatalog(ws);
}

/**
 * Drift: everything that is wrong right now.
 *   uncoded     error locations with no code
 *   duplicates  codes used at more than one location
 *   missing     codes in source with no registry/catalog entry
 *   stale       entries whose file, function or message is out of date, or not marked active
 *   orphaned    active entries whose code is no longer in source
 */
export function measureDrift(ws, form, truth) {
  const sites = scanSites(ws);
  const map = mapSites(truth, sites);
  const entries = entriesOf(ws, form);
  const counts = new Map();
  for (const s of sites) if (s.code) counts.set(s.code, (counts.get(s.code) ?? 0) + 1);
  const drift = { uncoded: 0, duplicates: 0, missing: 0, stale: 0, orphaned: 0 };
  drift.uncoded = [...map.values()].filter((s) => !s.code).length;
  drift.duplicates = [...counts.values()].filter((n) => n > 1).length;
  for (const code of counts.keys()) {
    const entry = entries[code];
    const site = sites.find((s) => s.code === code);
    if (!entry) drift.missing++;
    else if (entry.status !== "active" || FIELDS.some((f) => entry[f] !== site[f])) drift.stale++;
  }
  for (const [code, entry] of Object.entries(entries)) {
    if ((entry.status ?? "active") === "active" && !counts.has(code)) drift.orphaned++;
  }
  drift.total = drift.uncoded + drift.duplicates + drift.missing + drift.stale + drift.orphaned;
  // id -> code, for codes that identify exactly one location (used for stability and reuse).
  const unique = new Map();
  for (const [id, s] of map) if (s.code && counts.get(s.code) === 1) unique.set(id, s.code);
  return { drift, unique, map, counts };
}

/**
 * Tracks identity over time:
 *   codeChanges  a location that had its own code later has a different one
 *   reusedCodes  a code that identified one location later identifies a different one
 */
export class IdentityTracker {
  constructor() {
    this.codeOf = new Map();
    this.ownerOf = new Map();
    this.codeChanges = [];
    this.reusedCodes = [];
  }
  observe(eventId, unique) {
    for (const [id, code] of unique) {
      const before = this.codeOf.get(id);
      if (before && before !== code) this.codeChanges.push({ event: eventId, location: id });
      this.codeOf.set(id, code);
      const owner = this.ownerOf.get(code);
      if (owner && owner !== id && !this.reusedCodes.some((r) => r.code === code)) {
        this.reusedCodes.push({ event: eventId, code, from: owner, to: id });
      }
      this.ownerOf.set(code, id);
    }
  }
}
