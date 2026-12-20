/**
 * Accounting for every `throw` statement the scanner visits, so nothing is silently dropped:
 * each one is registered, unregistered, ambiguous or intentionally skipped, with a reason.
 */

export type ThrowOutcome = "registered" | "unregistered" | "ambiguous" | "skipped";

/** Why a throw was intentionally skipped (outcome `skipped`). */
export type SkipKind =
  /** `throw err`: rethrows a value created elsewhere (a caught error, a parameter, a shared constant). */
  | "rethrow"
  /** `throw "text"`, `throw 42`: a primitive has nowhere to carry a code. Throw an Error instead. */
  | "primitive"
  /** The line has `// callsign-ignore`. */
  | "ignored"
  /** Any other value that is not a new error created here (a member read, an await, a call that returns an existing error). */
  | "other";

export interface ThrowAccount {
  file: string;
  line: number;
  column: number;
  symbol: string | null;
  /** Source text of the thrown value (truncated). */
  expression: string;
  outcome: ThrowOutcome;
  /** Set when `outcome` is `skipped`. */
  skipKind: SkipKind | null;
  /** Why it is ambiguous or skipped; null when registered or unregistered. */
  reason: string | null;
  /** The codes already on the error(s) this throw creates; empty unless `registered`. */
  codes: string[];
}

export interface ThrowSummary {
  total: number;
  /** Already carry a code. */
  registered: number;
  /** Create an error that has no code yet (`callsign generate` gives it one). */
  unregistered: number;
  /** Look like they raise an error, but Callsign cannot prove they create a new one. */
  ambiguous: number;
  /** Intentionally not labelled, by reason. */
  skipped: number;
  skippedBy: Record<SkipKind, number>;
}

export function emptyThrowSummary(): ThrowSummary {
  return {
    total: 0,
    registered: 0,
    unregistered: 0,
    ambiguous: 0,
    skipped: 0,
    skippedBy: { rethrow: 0, primitive: 0, ignored: 0, other: 0 },
  };
}

export function summarizeThrows(throws: readonly ThrowAccount[]): ThrowSummary {
  const s = emptyThrowSummary();
  for (const t of throws) {
    s.total++;
    s[t.outcome]++;
    if (t.skipKind) s.skippedBy[t.skipKind]++;
  }
  return s;
}

export function addThrowSummaries(a: ThrowSummary, b: ThrowSummary): ThrowSummary {
  return {
    total: a.total + b.total,
    registered: a.registered + b.registered,
    unregistered: a.unregistered + b.unregistered,
    ambiguous: a.ambiguous + b.ambiguous,
    skipped: a.skipped + b.skipped,
    skippedBy: {
      rethrow: a.skippedBy.rethrow + b.skippedBy.rethrow,
      primitive: a.skippedBy.primitive + b.skippedBy.primitive,
      ignored: a.skippedBy.ignored + b.skippedBy.ignored,
      other: a.skippedBy.other + b.skippedBy.other,
    },
  };
}

const SKIP_LABEL: Record<SkipKind, string> = {
  rethrow: "rethrows of existing errors",
  primitive: "primitive values",
  ignored: "marked callsign-ignore",
  other: "other values that are not new errors",
};

/** One human-readable line, for example `42 throw statements: 30 registered, 2 new, 3 ambiguous, 7 skipped`. */
export function describeThrowSummary(
  s: ThrowSummary,
  labels: { registered?: string; unregistered?: string } = {},
): string[] {
  if (s.total === 0) return [];
  const lines = [
    `${s.total} throw statement${s.total === 1 ? "" : "s"} scanned: ${s.registered} ${labels.registered ?? "registered"}, ${s.unregistered} ${labels.unregistered ?? "without a code"}, ${s.ambiguous} ambiguous, ${s.skipped} skipped`,
  ];
  if (s.skipped) {
    const parts = (Object.keys(SKIP_LABEL) as SkipKind[])
      .filter((k) => s.skippedBy[k])
      .map((k) => `${s.skippedBy[k]} ${SKIP_LABEL[k]}`);
    lines.push(`  skipped: ${parts.join(", ")}`);
  }
  return lines;
}

/** Skipped throws worth a human glance. Plain rethrows are normal and not listed. */
export function notableSkips(throws: readonly ThrowAccount[]): ThrowAccount[] {
  return throws.filter((t) => t.outcome === "skipped" && t.skipKind !== "rethrow");
}
