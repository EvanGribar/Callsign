import { createHash } from "node:crypto";
import { exposureReport } from "./exposure.js";
import { summarizeThrows, type ThrowSummary } from "./throws.js";
import { changedFiles, stagedFiles, type ChangedFiles, type StagedFiles } from "./changed.js";
import { matchesTargetPaths, resolveTargetPaths } from "./target-paths.js";
import { BaselineError, baselinePath, compareBaseline, readBaseline, updateBaseline } from "./baseline.js";
import { CONFIG_FILE, type Enforcement, type LoadedConfig } from "./config.js";
import { generate, PROVISIONAL_NOTICE, type GenerateResult } from "./generate.js";
import { fixHint, orderedAutoFixActions, type AutoFixAction, type FixHint } from "./hints.js";
import { compareWithBase, findReuses, readBaseRegistry, retiredHistory } from "./integrity.js";
import { recover } from "./recover.js";
import {
  emptyRegistry,
  findDuplicates,
  readRegistry,
  reconcile,
  registryPath,
  type Registry,
  type RegistryChange,
} from "./registry.js";
import { detectCliRunner, formatCliJsonCommand } from "./runner.js";
import { scanProject, type AmbiguousSite, type ErrorSite, type ScanResult } from "./scan.js";
import { splitSites } from "./sites.js";
import { compareSites, normalizeRelPosix } from "./util.js";

export type CheckIssueType =
  | "parse-error"
  | "missing-identifier"
  | "duplicate-identifier"
  | "invalid-identifier"
  | "registry-missing"
  | "registry-invalid"
  | "registry-conflict"
  | "registry-out-of-date"
  /** Strict or baseline enforcement: a location that may raise an error, but that Callsign cannot prove creates one. */
  | "unresolved-error"
  /** Baseline enforcement: the baseline file does not exist. */
  | "baseline-missing"
  /** Baseline enforcement: the baseline file cannot be read. */
  | "baseline-invalid"
  /** Baseline enforcement: a recorded location is gone (fixed or moved), so the baseline can shrink. */
  | "baseline-stale"
  /** A retired code is on an error that is not the one it was retired from. */
  | "retired-code-reused"
  /** Compared with `--base`: a code that was in the registry there is gone. */
  | "registry-code-removed"
  /** Compared with `--base`: a retired record, or the namespace, was changed. */
  | "registry-history-modified"
  /** Compared with `--base`: an error's code was replaced by a new one. */
  | "identifier-changed"
  /** `--base` was given but the registry at the base could not be read. */
  | "integrity-base-unavailable"
  /** Exposure strict: a failure annotation's function shows a retired code and not its own. */
  | "stale-code-reference";

export interface CheckIssue {
  type: CheckIssueType;
  message: string;
  file?: string;
  line?: number;
  code?: string;
  /** For unresolved-error and baseline-stale: the location's function and expression, as the baseline stores them. */
  symbol?: string | null;
  expression?: string;
  /** How to fix this issue, for agents. */
  fix: FixHint;
}

type Issue = Omit<CheckIssue, "fix">;

/**
 * Which part of the project `check` reported on. `full` covers everything;
 * `changed` keeps only issues in files changed since `base`. When git cannot
 * list changes, `check --changed` falls back to `full` and says why in
 * `fallbackReason`, so a problem is never hidden.
 */
export type CheckScope =
  | { mode: "full"; base: string | null; fallbackReason: string | null }
  | { mode: "changed"; base: string; changedFiles: string[]; hiddenIssues: number }
  | { mode: "staged"; stagedFiles: string[]; hiddenIssues: number }
  | { mode: "paths"; paths: string[]; hiddenIssues: number };

export interface AppliedFix {
  action: "restore-registry-history" | "generate" | "prune-baseline";
  command: string;
  summary: string;
  dryRun: boolean;
  /** Present in workspace results to identify which project was fixed. */
  workspace?: string;
}

export interface CheckFixPreview {
  assigned: GenerateResult["assigned"];
  recoded: GenerateResult["recoded"];
  recodedReused: GenerateResult["recodedReused"];
  provisional: boolean;
  provisionalNotice: string | null;
}

export interface CheckFixOptions {
  /** Apply unsafe fixes (fixable duplicate identifiers and reused retired codes) alongside safe fixes. */
  unsafe?: boolean;
  /** Preview planned fixes without writing any files. */
  dryRun?: boolean;
}

export interface CheckResult {
  ok: boolean;
  /** True when every reported issue can be fixed by safe remediation actions (`callsign check --fix`). */
  autoFixable: boolean;
  /** Ordered safe auto-fixable actions present in `issues`. */
  autoFixActions: AutoFixAction[];
  issues: CheckIssue[];
  summary: {
    filesAnalyzed: number;
    errorLocations: number;
    identified: number;
    ambiguous: number;
    throws: ThrowSummary;
  };
  scope: CheckScope;
  /** How ambiguous locations were treated: `default` (not reported), `strict` (all reported) or `baseline` (new ones reported). */
  enforcement: Enforcement;
  /** Whether ambiguous locations were reported as `unresolved-error` issues (strict or baseline). */
  strict: boolean;
  /** Baseline enforcement only: the baseline file and how it matched. */
  baseline: { file: string; entries: number; covered: number; stale: number } | null;
  /** Set with `--base`: the revision the registry history was compared with (null otherwise). */
  integrity: { base: string; commit: string | null; compared: boolean } | null;
  /** Present with `--fix`: remediation actions applied (or planned when `--dry-run`) in execution order. */
  appliedFixes?: AppliedFix[];
  /** Present with `--fix --dry-run`: true when no files were written. */
  dryRun?: boolean;
  /** Present with `--fix --dry-run` when generate would mint provisional preview codes. */
  provisional?: boolean;
  /** Present with `--fix --dry-run` when generate would mint provisional preview codes. */
  provisionalNotice?: string | null;
  /** Present with `--fix --dry-run` when generate would assign or recode identifiers. */
  preview?: CheckFixPreview;
}

export interface CheckTruncated {
  totalIssues: number;
  omittedIssues: number;
  countsByType: Record<string, number>;
}

export type CompactCheckIssue = Omit<CheckIssue, "fix"> & {
  /** Reference into top-level `fixes` when `--compact` is enabled. */
  fixKey: string;
};

export type CompactCheckResult = Omit<CheckResult, "issues"> & {
  issues: CompactCheckIssue[];
  fixes: Record<string, FixHint>;
  truncated?: CheckTruncated;
};

/**
 * Trim `issues` to at most `maxIssues` entries and summarize the omitted issues by type.
 * Returns `truncated` only when at least one issue was omitted.
 */
export function truncateIssues<T extends { type: string }>(
  issues: T[],
  maxIssues?: number,
): { issues: T[]; truncated?: CheckTruncated } {
  if (maxIssues === undefined || issues.length <= maxIssues) {
    return { issues };
  }
  const kept = issues.slice(0, maxIssues);
  const omitted = issues.slice(maxIssues);
  const counts = new Map<string, number>();
  for (const issue of omitted) {
    counts.set(issue.type, (counts.get(issue.type) ?? 0) + 1);
  }
  const countsByType: Record<string, number> = {};
  for (const type of [...counts.keys()].sort()) {
    countsByType[type] = counts.get(type)!;
  }
  return {
    issues: kept,
    truncated: {
      totalIssues: issues.length,
      omittedIssues: omitted.length,
      countsByType,
    },
  };
}

/**
 * Deduplicate `fix` objects across emitted issues into a top-level `fixes` map keyed by
 * deterministic fix keys, replacing each issue's inline `fix` with `fixKey`.
 */
export function deduplicateFixes<
  T extends { fix: { action: string; command: string | null; autoFixable: boolean; instructions: string } },
>(issues: T[]): { issues: (Omit<T, "fix"> & { fixKey: string })[]; fixes: Record<string, T["fix"]> } {
  const bySignature = new Map<string, T["fix"]>();
  const signaturesByAction = new Map<string, Set<string>>();
  const issueSignatures: string[] = [];

  for (const issue of issues) {
    const { fix } = issue;
    const sig = JSON.stringify([fix.action, fix.command, fix.autoFixable, fix.instructions]);
    issueSignatures.push(sig);
    if (!bySignature.has(sig)) {
      bySignature.set(sig, fix);
      let set = signaturesByAction.get(fix.action);
      if (!set) {
        set = new Set<string>();
        signaturesByAction.set(fix.action, set);
      }
      set.add(sig);
    }
  }

  const keyBySignature = new Map<string, string>();
  const fixes: Record<string, T["fix"]> = {};
  for (const [sig, fix] of bySignature) {
    const actionSigs = signaturesByAction.get(fix.action)!;
    const key =
      actionSigs.size === 1
        ? fix.action
        : `${fix.action}#${createHash("sha256").update(sig).digest("hex").slice(0, 8)}`;
    keyBySignature.set(sig, key);
    fixes[key] = fix;
  }

  const compactIssues = issues.map((issue, idx) => {
    const { fix: _fix, ...rest } = issue;
    return { ...rest, fixKey: keyBySignature.get(issueSignatures[idx]!)! };
  });

  return { issues: compactIssues, fixes };
}

/** Format a single-project `CheckResult` for `--json` output with optional `--compact` and `--max-issues`. */
export function formatCheckJson(
  result: CheckResult,
  options: { compact?: boolean; maxIssues?: number } = {},
): (CheckResult & { truncated?: CheckTruncated }) | CompactCheckResult {
  const { issues: kept, truncated } = truncateIssues(result.issues, options.maxIssues);
  if (options.compact) {
    const { issues, fixes } = deduplicateFixes(kept);
    return { ...result, issues, fixes, ...(truncated ? { truncated } : {}) };
  }
  return { ...result, issues: kept, ...(truncated ? { truncated } : {}) };
}

export interface CheckOptions {
  /** Only report issues in files changed since this git revision (`true` = since HEAD). */
  changed?: string | true;
  /** Only report issues in files staged in the git index. */
  staged?: boolean;
  /** Only report issues in the given project-relative files or directories. */
  paths?: string[];
  /** How to treat ambiguous locations. Defaults to `enforcement` in callsign.config.json. */
  enforcement?: Enforcement;
  /**
   * Compare the registry history with this git revision (the merge base with HEAD):
   * report codes removed, retired records rewritten and identifiers replaced.
   */
  base?: string;
  /** Do not report `identifier-changed` (for a deliberate replacement). */
  allowIdentifierChanges?: boolean;
  /** With `changed`: the answer already computed for this project (a workspace asks git once per repository). */
  changedResult?: ChangedFiles;
  /** With `staged`: the answer already computed for this project (a workspace asks git once per repository). */
  stagedResult?: StagedFiles;
  /** Already-resolved project-relative target paths (internal, used by workspace routing). */
  resolvedPaths?: string[];
}

/** Issue types that make the whole result unreliable, so `--changed` always reports them. */
const ALWAYS_REPORTED = new Set<CheckIssueType>([
  "parse-error",
  "registry-invalid",
  "registry-conflict",
  "registry-missing",
  "baseline-missing",
  "baseline-invalid",
  "registry-code-removed",
  "registry-history-modified",
  "integrity-base-unavailable",
]);

const FULL: CheckScope = { mode: "full", base: null, fallbackReason: null };

const CHANGE_DETAILS: Record<Exclude<RegistryChange["change"], "updated">, string> = {
  added: "is in source but not in the registry",
  retired: "is registered as active but no longer in source",
  reactivated: "is registered as retired but is in source",
};

export async function check(loaded: LoadedConfig, options: CheckOptions = {}): Promise<CheckResult> {
  return (await checkProject(loaded, options)).result;
}

/**
 * Run `check`, apply applicable remediation actions in deterministic order
 * (1. recover registry history from `--base`, 2. `generate` with optional `--unsafe`,
 * 3. `baseline --prune`), then re-run `check` when files were modified.
 */
export async function checkAndFix(
  loaded: LoadedConfig,
  options: CheckOptions & CheckFixOptions = {},
): Promise<CheckResult> {
  const dryRun = Boolean(options.dryRun);
  const unsafe = Boolean(options.unsafe);
  const { runner } = detectCliRunner(loaded.root);
  const initial = await check(loaded, options);
  const appliedFixes: AppliedFix[] = [];
  let preview: CheckFixPreview | undefined;
  const hasParseError = initial.issues.some((i) => i.type === "parse-error");

  if (!hasParseError) {
    // 1. Recover registry history when --base is a valid revision.
    const recoverIssue = initial.issues.find((i) => i.fix.action === "restore-registry-history" && i.fix.autoFixable);
    if (recoverIssue && options.base !== undefined) {
      const r = await recover(loaded, { from: [options.base], dryRun });
      if (r.problems.length === 0 && r.failures.length === 0 && (r.recovered.length > 0 || r.registry.changed)) {
        appliedFixes.push({
          action: "restore-registry-history",
          command: recoverIssue.fix.command ?? formatCliJsonCommand(runner, `recover --from ${options.base}`),
          summary: `${r.recovered.length} codes ${dryRun ? "would be recovered" : "recovered"} from ${options.base}`,
          dryRun,
        });
      }
    }

    // 2. Run generate (with fixDuplicates / fixReused when --unsafe is enabled).
    const needsGenerate =
      initial.issues.some((i) => i.fix.action === "generate") ||
      (unsafe && initial.issues.some((i) => i.type === "duplicate-identifier" || i.type === "retired-code-reused"));
    if (needsGenerate) {
      const r = await generate(loaded, { dryRun, fixDuplicates: unsafe, fixReused: unsafe });
      if (
        r.problems.length === 0 &&
        (r.assigned.length > 0 || r.recoded.length > 0 || r.recodedReused.length > 0 || r.registry.changed)
      ) {
        const parts: string[] = [];
        if (r.assigned.length > 0 || (r.recoded.length === 0 && r.recodedReused.length === 0)) {
          parts.push(`${r.assigned.length} identifiers ${dryRun ? "would be generated" : "generated"}`);
        }
        if (r.recoded.length > 0) {
          parts.push(
            `${r.recoded.length} duplicate ${r.recoded.length === 1 ? "copy" : "copies"} ${dryRun ? "would be recoded" : "recoded"}`,
          );
        }
        if (r.recodedReused.length > 0) {
          parts.push(
            `${r.recodedReused.length} reused retired ${r.recodedReused.length === 1 ? "code" : "codes"} ${dryRun ? "would be recoded" : "recoded"}`,
          );
        }
        parts.push(`registry ${r.registry.changed ? (dryRun ? "would be updated" : "updated") : "unchanged"}`);
        const cmdArgs = ["generate"];
        if (unsafe && r.recoded.length > 0) cmdArgs.push("--fix-duplicates");
        if (unsafe && r.recodedReused.length > 0) cmdArgs.push("--fix-reused");
        appliedFixes.push({
          action: "generate",
          command: formatCliJsonCommand(runner, cmdArgs.join(" ")),
          summary: parts.join(", "),
          dryRun,
        });
        if (dryRun) {
          preview = {
            assigned: r.assigned,
            recoded: r.recoded,
            recodedReused: r.recodedReused,
            provisional: r.provisional,
            provisionalNotice: r.provisional ? PROVISIONAL_NOTICE : null,
          };
        }
      }
    }

    // 3. Prune stale baseline entries.
    const needsPrune = initial.issues.some((i) => i.fix.action === "prune-baseline");
    if (needsPrune) {
      const r = await updateBaseline(loaded, { prune: true, dryRun });
      if (r.removed.length > 0 || r.changed) {
        appliedFixes.push({
          action: "prune-baseline",
          command: formatCliJsonCommand(runner, "baseline --prune"),
          summary: `${r.removed.length} stale baseline ${r.removed.length === 1 ? "entry" : "entries"} ${dryRun ? "would be removed" : "removed"}`,
          dryRun,
        });
      }
    }
  }

  if (dryRun) {
    return {
      ...initial,
      appliedFixes,
      dryRun: true,
      ...(preview ? { provisional: preview.provisional, provisionalNotice: preview.provisionalNotice, preview } : {}),
    };
  }
  if (appliedFixes.length === 0) {
    return { ...initial, appliedFixes };
  }
  const after = await check(loaded, options);
  return { ...after, appliedFixes };
}

export interface CheckProjectOptions extends CheckOptions {
  /** Retain each file's full source string on `FileScan.source` when running a fresh scan. */
  includeSource?: boolean;
  /** Internal: reuse a precomputed scan snapshot when no source files changed since it was taken. */
  scan?: ScanResult;
}

export type CheckProjectResult = {
  result: CheckResult;
  scan: ScanResult;
  registry: Registry | null;
  exposure?: Awaited<ReturnType<typeof exposureReport>>;
};

/** `check`, also returning the scan and registry it read (so `manifest` does not read them twice). */
export async function checkProject(
  loaded: LoadedConfig,
  options: CheckProjectOptions = {},
): Promise<CheckProjectResult> {
  const { namespace } = loaded.config;
  // Validate positional paths against the project boundary before scanning.
  const targetPaths =
    options.resolvedPaths !== undefined
      ? options.resolvedPaths
      : options.paths !== undefined
        ? resolveTargetPaths(loaded.root, options.paths)
        : undefined;
  const includeSource = options.includeSource ?? loaded.config.exposure === "strict";
  const scan = options.scan ?? (await scanProject(loaded, { includeSource }));
  const sites = splitSites(scan, namespace);
  const issues = sourceIssues(scan, sites, namespace);
  const enforcement = options.enforcement ?? loaded.config.enforcement;
  const { issues: ambiguityIssues, baseline } = enforce(loaded, scan, enforcement);
  issues.push(...ambiguityIssues);
  const { issues: registryProblems, registry } = registryIssues(loaded, scan, sites.valid);
  issues.push(...registryProblems);
  const { issues: integrityIssues, integrity } = integrityIssuesFor(loaded, scan, sites.valid, registry, options);
  issues.push(...integrityIssues);

  const exposure = loaded.config.exposure === "strict" ? await exposureReport(loaded, { registry, scan }) : undefined;
  if (exposure) {
    for (const f of exposure.findings) {
      if (f.severity !== "violation") continue;
      const stale = f.references
        .filter((r) => r.kind === "retired")
        .map((r) => r.code)
        .join(", ");
      issues.push({
        type: "stale-code-reference",
        file: f.file,
        line: f.line,
        code: f.code ?? undefined,
        symbol: f.symbol,
        message: `This failure's function shows its older, retired code ${stale} and not its current code ${f.code}`,
      });
    }
  }

  const registryFile = normalizeRelPosix(loaded.config.registry);
  const baselineFile = normalizeRelPosix(loaded.config.baseline);
  const { reported, scope } =
    options.changed !== undefined
      ? limitToChanged(loaded, issues, options.changed, registryFile, baselineFile, options.changedResult)
      : options.staged
        ? limitToStaged(loaded, issues, registryFile, baselineFile, options.stagedResult)
        : targetPaths !== undefined
          ? limitToPaths(issues, targetPaths, registryFile, baselineFile)
          : { reported: issues, scope: FULL };

  const { runner } = detectCliRunner(loaded.root);
  const withFixes = reported.map((i) => ({
    ...i,
    fix: fixHint(i, { registryFile, baselineFile, configFile: CONFIG_FILE, base: options.base, runner }),
  }));
  const result: CheckResult = {
    ok: withFixes.length === 0,
    autoFixable: withFixes.length > 0 && withFixes.every((i) => i.fix.autoFixable),
    autoFixActions: orderedAutoFixActions(withFixes),
    issues: withFixes,
    summary: {
      filesAnalyzed: scan.files.length,
      errorLocations: scan.sites.length,
      identified: sites.identified.length,
      ambiguous: scan.ambiguous.length,
      throws: summarizeThrows(scan.throws),
    },
    scope,
    enforcement,
    strict: enforcement !== "default",
    baseline,
    integrity,
  };
  return { result, scan, registry, exposure };
}

/** Ambiguous locations reported under `strict` (all of them) or `baseline` (those not in the baseline). */
function enforce(
  loaded: LoadedConfig,
  scan: ScanResult,
  enforcement: Enforcement,
): { issues: Issue[]; baseline: CheckResult["baseline"] } {
  const unresolved = (a: AmbiguousSite): Issue => ({
    type: "unresolved-error",
    file: a.file,
    line: a.line,
    symbol: a.symbol,
    expression: a.expression,
    message: `Cannot tell whether \`${a.expression}\` creates an error: ${a.reason}`,
  });
  if (enforcement === "default") return { issues: [], baseline: null };
  if (enforcement === "strict") return { issues: scan.ambiguous.map(unresolved), baseline: null };

  const file = loaded.config.baseline;
  let recorded: ReturnType<typeof readBaseline>;
  try {
    recorded = readBaseline(baselinePath(loaded));
  } catch (err) {
    if (!(err instanceof BaselineError)) throw err;
    return {
      issues: [{ type: "baseline-invalid", file, message: [err.message, ...err.details].join("; ") }],
      baseline: null,
    };
  }
  if (!recorded) {
    return {
      issues: [
        { type: "baseline-missing", file, message: "Baseline enforcement is on, but the baseline file does not exist" },
      ],
      baseline: null,
    };
  }
  const { covered, uncovered, stale } = compareBaseline(scan.ambiguous, recorded);
  const issues = uncovered.map(unresolved);
  // A partial scan cannot tell whether an entry is really gone.
  if (scan.problems.length === 0) {
    for (const e of stale) {
      issues.push({
        type: "baseline-stale",
        file: e.file,
        symbol: e.symbol,
        expression: e.expression,
        message: `Baseline entry \`${e.expression}\`${e.symbol ? ` in ${e.symbol}` : ""} no longer matches an ambiguous location`,
      });
    }
  }
  return {
    issues,
    baseline: {
      file,
      entries: recorded.entries.length,
      covered: covered.length,
      stale: scan.problems.length === 0 ? stale.length : 0,
    },
  };
}

/** Parse errors, and sites that are unidentified, invalid or duplicated. */
function sourceIssues(
  scan: ScanResult,
  { valid, invalid, missing }: ReturnType<typeof splitSites>,
  namespace: string,
): Issue[] {
  const issues: Issue[] = scan.problems.map((p) => ({ type: "parse-error", file: p.file, message: p.message }));
  for (const s of missing) {
    issues.push({
      type: "missing-identifier",
      file: s.file,
      line: s.line,
      message:
        s.type === "failure-site"
          ? "Missing failure identifier: run generate to write it into the `callsign:failure` comment"
          : "Missing error identifier",
    });
  }
  for (const s of invalid) {
    issues.push({
      type: "invalid-identifier",
      file: s.file,
      line: s.line,
      code: s.code!,
      message: s.code
        ? `Invalid identifier ${s.code} (expected ${namespace}-XXXXXXXX)`
        : `Invalid identifier (expected a static ${namespace}-XXXXXXXX string literal)`,
    });
  }
  for (const d of findDuplicates(valid)) {
    for (const s of d.sites) {
      issues.push({
        type: "duplicate-identifier",
        file: s.file,
        line: s.line,
        code: d.code,
        message: `Duplicate identifier: ${d.code}`,
      });
    }
  }
  return issues;
}

/** Problems with the registry file itself, and codes where it disagrees with the source. */
function registryIssues(
  loaded: LoadedConfig,
  scan: ScanResult,
  valid: ErrorSite[],
): { issues: Issue[]; registry: Registry | null } {
  const { namespace, registry: file } = loaded.config;
  const issues: Issue[] = [];
  let previous: Registry | null;
  try {
    const read = readRegistry(registryPath(loaded.root, file));
    previous = read.registry;
    if (read.conflicted)
      issues.push({ type: "registry-conflict", file, message: "Registry has git merge conflict markers" });
  } catch (err) {
    const details = (err as { details?: string[] }).details ?? [];
    issues.push({ type: "registry-invalid", file, message: [(err as Error).message, ...details].join("; ") });
    return { issues, registry: null };
  }
  // A partial scan cannot be compared with the registry.
  if (scan.problems.length > 0) return { issues, registry: previous };
  if (!previous && valid.length > 0) {
    issues.push({ type: "registry-missing", file, message: "Registry file does not exist" });
    return { issues, registry: previous };
  }
  if (previous && previous.namespace !== namespace) {
    issues.push({
      type: "registry-invalid",
      file,
      message: `Registry namespace ${previous.namespace} does not match config namespace ${namespace}`,
    });
    return { issues, registry: previous };
  }
  const { changes } = reconcile(namespace, valid, previous ?? emptyRegistry(namespace));
  const firstSite = new Map<string, ErrorSite>();
  for (const s of [...valid].sort(compareSites)) if (!firstSite.has(s.code!)) firstSite.set(s.code!, s);
  for (const c of changes) {
    const detail = c.change === "updated" ? `has changed (${c.fields?.join(", ")})` : CHANGE_DETAILS[c.change];
    // Point at the source location, or for a retired code, at the file the registry last named.
    const site = firstSite.get(c.code);
    const where = site ? { file: site.file, line: site.line } : { file: previous?.errors[c.code]?.file };
    issues.push({ type: "registry-out-of-date", ...where, code: c.code, message: `${c.code} ${detail}` });
  }
  return { issues, registry: previous };
}

/**
 * Registry history protection: retired codes on unrelated errors (always), and
 * with `base`, what changed in the history since the base revision.
 */
function integrityIssuesFor(
  loaded: LoadedConfig,
  scan: ScanResult,
  valid: ErrorSite[],
  registry: Registry | null,
  options: CheckOptions,
): { issues: Issue[]; integrity: CheckResult["integrity"] } {
  const file = loaded.config.registry;
  const issues: Issue[] = [];
  let integrity: CheckResult["integrity"] = null;
  let baseRegistry: Registry | null = null;
  if (options.base !== undefined) {
    const read = readBaseRegistry(loaded, options.base);
    if (!read.ok) {
      issues.push({
        type: "integrity-base-unavailable",
        file,
        message: `Registry history was not compared with ${read.base}: ${read.reason}`,
      });
      integrity = { base: read.base, commit: null, compared: false };
    } else {
      integrity = { base: read.base, commit: read.commit, compared: true };
      baseRegistry = read.registry;
      if (baseRegistry) {
        for (const f of compareWithBase(
          baseRegistry,
          registry,
          valid,
          scan.problems.length === 0,
          loaded.config.namespace,
          options.allowIdentifierChanges ?? false,
        )) {
          issues.push({
            type: f.type,
            ...(f.site ? { file: f.site.file, line: f.site.line, symbol: f.site.symbol } : { file }),
            ...(f.code ? { code: f.code } : {}),
            message: f.message,
          });
        }
      }
    }
  }
  for (const { site, retired } of findReuses(valid, retiredHistory(baseRegistry, registry))) {
    issues.push({
      type: "retired-code-reused",
      file: site.file,
      line: site.line,
      code: site.code!,
      message: `${site.code} was retired from ${retired.file}${retired.symbol ? ` (${retired.symbol})` : ""} and cannot identify a different error`,
    });
  }
  return { issues, integrity };
}

/** `check --changed`: keep issues in changed files, or fall back to the full result and say why. */
function limitToChanged(
  loaded: LoadedConfig,
  issues: Issue[],
  changedOption: string | true,
  registryFile: string,
  baselineFile: string,
  known?: ChangedFiles,
): { reported: Issue[]; scope: CheckScope } {
  const changed = known ?? changedFiles(loaded.root, changedOption === true ? undefined : changedOption);
  if (!changed.ok)
    return { reported: issues, scope: { mode: "full", base: changed.base, fallbackReason: changed.reason } };
  if (changed.files.includes(CONFIG_FILE)) {
    // Changing include/exclude or the namespace can affect any file.
    return { reported: issues, scope: { mode: "full", base: changed.base, fallbackReason: `${CONFIG_FILE} changed` } };
  }
  if (changed.files.includes(baselineFile)) {
    // Changing the baseline can affect unresolved-error and baseline-stale in any file.
    return { reported: issues, scope: { mode: "full", base: changed.base, fallbackReason: `${baselineFile} changed` } };
  }
  const files = new Set(changed.files);
  const registryChanged = files.has(registryFile);
  const reported = issues.filter(
    (i) =>
      ALWAYS_REPORTED.has(i.type) ||
      (registryChanged && i.type === "registry-out-of-date") ||
      i.file === undefined ||
      files.has(i.file),
  );
  return {
    reported,
    scope: {
      mode: "changed",
      base: changed.base,
      changedFiles: changed.files,
      hiddenIssues: issues.length - reported.length,
    },
  };
}

/** `check --staged`: keep issues in files staged in the git index, or fall back to full and say why. */
function limitToStaged(
  loaded: LoadedConfig,
  issues: Issue[],
  registryFile: string,
  baselineFile: string,
  known?: StagedFiles,
): { reported: Issue[]; scope: CheckScope } {
  const staged = known ?? stagedFiles(loaded.root);
  if (!staged.ok) return { reported: issues, scope: { mode: "full", base: null, fallbackReason: staged.reason } };
  if (staged.files.includes(CONFIG_FILE)) {
    return { reported: issues, scope: { mode: "full", base: null, fallbackReason: `${CONFIG_FILE} is staged` } };
  }
  if (staged.files.includes(baselineFile)) {
    return { reported: issues, scope: { mode: "full", base: null, fallbackReason: `${baselineFile} is staged` } };
  }
  const files = new Set(staged.files);
  const registryChanged = files.has(registryFile);
  const reported = issues.filter(
    (i) =>
      ALWAYS_REPORTED.has(i.type) ||
      (registryChanged && i.type === "registry-out-of-date") ||
      i.file === undefined ||
      files.has(i.file),
  );
  return {
    reported,
    scope: { mode: "staged", stagedFiles: staged.files, hiddenIssues: issues.length - reported.length },
  };
}

/** `check [paths...]`: keep issues in targeted files/directories, or fall back to full on config/baseline targets. */
function limitToPaths(
  issues: Issue[],
  targets: string[],
  registryFile: string,
  baselineFile: string,
): { reported: Issue[]; scope: CheckScope } {
  if (matchesTargetPaths(CONFIG_FILE, targets)) {
    return { reported: issues, scope: { mode: "full", base: null, fallbackReason: `${CONFIG_FILE} was targeted` } };
  }
  if (matchesTargetPaths(baselineFile, targets)) {
    return { reported: issues, scope: { mode: "full", base: null, fallbackReason: `${baselineFile} was targeted` } };
  }
  const registryTargeted = matchesTargetPaths(registryFile, targets);
  const reported = issues.filter(
    (i) =>
      ALWAYS_REPORTED.has(i.type) ||
      (registryTargeted && i.type === "registry-out-of-date") ||
      i.file === undefined ||
      matchesTargetPaths(i.file, targets),
  );
  return {
    reported,
    scope: {
      mode: "paths",
      paths: targets.map((t) => (t === "" ? "." : t)),
      hiddenIssues: issues.length - reported.length,
    },
  };
}
