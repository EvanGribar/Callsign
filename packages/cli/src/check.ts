import { exposureReport } from "./exposure.js";
import { summarizeThrows, type ThrowSummary } from "./throws.js";
import { changedFiles, type ChangedFiles } from "./changed.js";
import { BaselineError, baselinePath, compareBaseline, readBaseline } from "./baseline.js";
import { CONFIG_FILE, type Enforcement, type LoadedConfig } from "./config.js";
import { fixHint, type FixHint } from "./hints.js";
import { compareWithBase, findReuses, readBaseRegistry, retiredHistory } from "./integrity.js";
import {
  emptyRegistry,
  findDuplicates,
  readRegistry,
  reconcile,
  registryPath,
  type Registry,
  type RegistryChange,
} from "./registry.js";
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
  | { mode: "changed"; base: string; changedFiles: string[]; hiddenIssues: number };

export interface CheckResult {
  ok: boolean;
  /** True when every issue can be fixed by running `callsign generate` alone. */
  autoFixable: boolean;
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
}

export interface CheckOptions {
  /** Only report issues in files changed since this git revision (`true` = since HEAD). */
  changed?: string | true;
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

/** `check`, also returning the scan and registry it read (so `manifest` does not read them twice). */
export async function checkProject(
  loaded: LoadedConfig,
  options: CheckOptions = {},
): Promise<{
  result: CheckResult;
  scan: ScanResult;
  registry: Registry | null;
  exposure?: Awaited<ReturnType<typeof exposureReport>>;
}> {
  const { namespace } = loaded.config;
  const scan = await scanProject(loaded);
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
    options.changed === undefined
      ? { reported: issues, scope: FULL }
      : limitToChanged(loaded, issues, options.changed, registryFile, baselineFile, options.changedResult);

  const withFixes = reported.map((i) => ({
    ...i,
    fix: fixHint(i, { registryFile, baselineFile, base: options.base }),
  }));
  const result: CheckResult = {
    ok: withFixes.length === 0,
    autoFixable: withFixes.length > 0 && withFixes.every((i) => i.fix.autoFixable && i.fix.action === "generate"),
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
      message: `Invalid identifier ${s.code} (expected ${namespace}-XXXXXXXX)`,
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
