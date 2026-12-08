import type { Duplicate, RegistryEntry } from "./registry.js";
import type { ErrorSite } from "./scan.js";

/**
 * How Callsign would settle one duplicated code.
 *
 * The registry records where each code was first registered (file, function,
 * error type, message). The location that still matches that record is the
 * original and keeps its code; every other location is a copy and can get a
 * new code. When the registry cannot single out exactly one location, the
 * duplicate is ambiguous and Callsign changes nothing.
 */
export interface DuplicateResolution {
  code: string;
  /** Every location that carries the code. */
  sites: ErrorSite[];
  /** The location that keeps the code, or null when Callsign cannot tell. */
  original: ErrorSite | null;
  /** Locations that would get new codes (empty when ambiguous). */
  copies: ErrorSite[];
  reason: string;
}

type Field = "file" | "symbol" | "kind" | "message";

const TIERS: { fields: Field[]; label: string }[] = [
  { fields: ["file", "symbol", "kind", "message"], label: "file, function, error type and message" },
  { fields: ["file", "symbol"], label: "file and function" },
];

function describe(site: ErrorSite): string {
  return `${site.file}:${site.line}${site.symbol ? ` (${site.symbol})` : ""}`;
}

export function resolveDuplicate(duplicate: Duplicate, entry: RegistryEntry | undefined): DuplicateResolution {
  const { code, sites } = duplicate;
  if (!entry) {
    return {
      code,
      sites,
      original: null,
      copies: [],
      reason: `${code} is not in the registry yet, so there is no record of which location is the original`,
    };
  }
  const where = `${entry.file}${entry.symbol ? ` (${entry.symbol})` : ""}`;
  for (const tier of TIERS) {
    const matches = sites.filter((s) => tier.fields.every((f) => s[f] === entry[f]));
    if (matches.length === 1) {
      const original = matches[0]!;
      return {
        code,
        sites,
        original,
        copies: sites.filter((s) => s !== original),
        reason: `${describe(original)} matches the registered ${tier.label}; the other locations are copies`,
      };
    }
    if (matches.length > 1) {
      return {
        code,
        sites,
        original: null,
        copies: [],
        reason: `${matches.length} locations match the registered ${tier.label} (${where}), so Callsign cannot tell which is the original`,
      };
    }
  }
  return {
    code,
    sites,
    original: null,
    copies: [],
    reason: `No location matches the registered file and function (${where}); the original may have moved or been renamed`,
  };
}
