import { changedFiles } from "./changed.js";
import { CONFIG_FILE, type LoadedConfig } from "./config.js";
import { fixHint, type FixHint } from "./hints.js";
import { emptyRegistry, findDuplicates, readRegistry, reconcile, registryPath, type Registry, type RegistryChange } from "./registry.js";
import { scanProject, type ErrorSite, type ScanResult } from "./scan.js";
import { splitSites } from "./sites.js";
import { compareSites, toPosix } from "./util.js";

export type CheckIssueType =
  | "parse-error"
  | "missing-identifier"
  | "duplicate-identifier"
  | "invalid-identifier"
  | "registry-missing"
  | "registry-invalid"
  | "registry-conflict"
  | "registry-out-of-date"
  /** Strict mode only: a location that may raise an error, but that Callsign cannot prove creates one. */
  | "unresolved-error";

export interface CheckIssue {
  type: CheckIssueType;
  message: string;
  file?: string;
  line?: number;
  code?: string;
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
  summary: { filesAnalyzed: number; errorLocations: number; identified: number; ambiguous: number };
  scope: CheckScope;
  /** Whether ambiguous locations were reported as `unresolved-error` issues. */
  strict: boolean;
}

export interface CheckOptions {
  /** Only report issues in files changed since this git revision (`true` = since HEAD). */
  changed?: string | true;
  /** Report ambiguous locations as issues. Defaults to `strict` in callsign.config.json. */
  strict?: boolean;
}

/** Issue types that make the whole result unreliable, so `--changed` always reports them. */
const ALWAYS_REPORTED = new Set<CheckIssueType>(["parse-error", "registry-invalid", "registry-conflict", "registry-missing"]);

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
): Promise<{ result: CheckResult; scan: ScanResult; registry: Registry | null }> {
  const { namespace } = loaded.config;
  const scan = await scanProject(loaded);
  const sites = splitSites(scan, namespace);
  const issues = sourceIssues(scan, sites, namespace);
  const strict = options.strict ?? loaded.config.strict;
  if (strict) {
    for (const a of scan.ambiguous) {
      issues.push({
        type: "unresolved-error",
        file: a.file,
        line: a.line,
        message: `Cannot tell whether \`${a.expression}\` creates an error: ${a.reason}`,
      });
    }
  }
  const { issues: registryProblems, registry } = registryIssues(loaded, scan, sites.valid);
  issues.push(...registryProblems);

  const registryFile = toPosix(loaded.config.registry).replace(/^\.\//, "");
  const { reported, scope } = options.changed === undefined ? { reported: issues, scope: FULL } : limitToChanged(loaded, issues, options.changed, registryFile);

  const withFixes = reported.map((i) => ({ ...i, fix: fixHint(i, registryFile) }));
  const result: CheckResult = {
    ok: withFixes.length === 0,
    autoFixable: withFixes.length > 0 && withFixes.every((i) => i.fix.autoFixable),
    issues: withFixes,
    summary: {
      filesAnalyzed: scan.files.length,
      errorLocations: scan.sites.length,
      identified: sites.identified.length,
      ambiguous: scan.ambiguous.length,
    },
    scope,
    strict,
  };
  return { result, scan, registry };
}

/** Parse errors, and sites that are unidentified, invalid or duplicated. */
function sourceIssues(scan: ScanResult, { valid, invalid, missing }: ReturnType<typeof splitSites>, namespace: string): Issue[] {
  const issues: Issue[] = scan.problems.map((p) => ({ type: "parse-error", file: p.file, message: p.message }));
  for (const s of missing) {
    issues.push({ type: "missing-identifier", file: s.file, line: s.line, message: "Missing error identifier" });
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
      issues.push({ type: "duplicate-identifier", file: s.file, line: s.line, code: d.code, message: `Duplicate identifier: ${d.code}` });
    }
  }
  return issues;
}

/** Problems with the registry file itself, and codes where it disagrees with the source. */
function registryIssues(loaded: LoadedConfig, scan: ScanResult, valid: ErrorSite[]): { issues: Issue[]; registry: Registry | null } {
  const { namespace, registry: file } = loaded.config;
  const issues: Issue[] = [];
  let previous: Registry | null;
  try {
    const read = readRegistry(registryPath(loaded.root, file));
    previous = read.registry;
    if (read.conflicted) issues.push({ type: "registry-conflict", file, message: "Registry has git merge conflict markers" });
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

/** `check --changed`: keep issues in changed files, or fall back to the full result and say why. */
function limitToChanged(
  loaded: LoadedConfig,
  issues: Issue[],
  changedOption: string | true,
  registryFile: string,
): { reported: Issue[]; scope: CheckScope } {
  const changed = changedFiles(loaded.root, changedOption === true ? undefined : changedOption);
  if (!changed.ok) return { reported: issues, scope: { mode: "full", base: changed.base, fallbackReason: changed.reason } };
  if (changed.files.includes(CONFIG_FILE)) {
    // Changing include/exclude or the namespace can affect any file.
    return { reported: issues, scope: { mode: "full", base: changed.base, fallbackReason: `${CONFIG_FILE} changed` } };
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
    scope: { mode: "changed", base: changed.base, changedFiles: changed.files, hiddenIssues: issues.length - reported.length },
  };
}
