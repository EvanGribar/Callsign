import { summarizeThrows, type ThrowAccount, type ThrowSummary } from "./throws.js";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { isSymlink, resolveInside } from "./boundary.js";
import { CONFIG_FILE, loadConfig, writeDefaultConfig, type Enforcement as EnforcementLevel, type LoadedConfig } from "./config.js";
import { locateManifest, readManifest } from "./manifests.js";
import { emptyRegistry, findDuplicates, loadRegistry, registryPath, type Registry, type RegistryEntry } from "./registry.js";
import { scanProject, scanSource, type AmbiguousSite, type ErrorSite, type ScanProblem, type ScanResult } from "./scan.js";
import type { FailureReport } from "./failures.js";
import { languageOf } from "./languages/catalog.js";
import { buildForeignIndex } from "./languages/foreign.js";
import { splitSites, viewSite, type SiteView } from "./sites.js";
import { detectCliRunner, formatCliCommand, formatCliJsonCommand } from "./runner.js";
import { toPosix } from "./util.js";
import { configFor, detectLanguages, type LanguageUse } from "./languages/detect.js";

// ---------------------------------------------------------------- init

/** Throws Callsign could not prove create an error, and how strictly to enforce them. */
export interface InitAdvice {
  /** Throw statements that look like they raise an error but were not proven to create a new one. */
  unprovenThrows: number;
  /** The first few, so a person or agent can look at them (full list: `callsign scan --json`). */
  examples: { file: string; line: number; expression: string; reason: string | null }[];
  /** The enforcement level the config has now. */
  enforcement: EnforcementLevel;
  /** What Callsign suggests. Never applied automatically; changing it is the project owner's call. */
  recommended: EnforcementLevel;
  /** One sentence on why, written for the person reading `init`'s output. */
  reason: string;
  /** Steps to adopt the recommendation, empty when there is nothing to do. */
  nextSteps: string[];
}

export interface InitResult {
  configPath: string;
  configCreated: boolean;
  namespace: string;
  summary: ScanSummary;
  advice: InitAdvice;
  /**
   * The languages found in the project, and whether the config covers each. Only a new config is
   * written from this; an existing one is left as it is.
   */
  languages: LanguageUse[];
}

/** Up to this many unproven throws, fixing each one (making it provable) is practical: suggest `strict`. */
const STRICT_MAX = 5;
const EXAMPLES = 5;

function adviseEnforcement(summary: ScanSummary, current: EnforcementLevel, runner: string): InitAdvice {
  const unproven = summary.throws.filter((t) => t.outcome === "ambiguous");
  const base = {
    unprovenThrows: unproven.length,
    examples: unproven.slice(0, EXAMPLES).map((t) => ({ file: t.file, line: t.line, expression: t.expression, reason: t.reason })),
    enforcement: current,
  };
  if (unproven.length === 0) {
    return { ...base, recommended: current, reason: "Every throw Callsign found is either registered, ready for a code or deliberately skipped, so the default is enough.", nextSteps: [] };
  }
  const n = `${unproven.length} throw${unproven.length === 1 ? "" : "s"}`;
  const checkCmd = formatCliCommand(runner, "check");
  if (current !== "default") {
    return { ...base, recommended: current, reason: `${n} cannot be proven to create an error; \`${current}\` enforcement is already on, so \`${checkCmd}\` reports them.`, nextSteps: [] };
  }
  const resolve = `Look at them with \`${formatCliJsonCommand(runner, "scan")}\` (the \`ambiguous\` list and \`throws\` with outcome \`ambiguous\`), and resolve each: make it provable (import the error class or factory directly, or add the package to \`packageErrors\`), add \`// callsign-track\` on the line above and run \`${formatCliCommand(runner, "generate")}\`, or mark it \`// callsign-ignore\`.`;
  if (unproven.length <= STRICT_MAX) {
    return {
      ...base,
      recommended: "strict",
      reason: `${n} cannot be proven to create an error and the default lets \`${checkCmd}\` pass over them silently. There are few enough to resolve now, then \`strict\` keeps new ones from slipping in.`,
      nextSteps: [resolve, `Set "enforcement": "strict" in callsign.config.json (ask the project owner), then run \`${checkCmd}\`.`],
    };
  }
  return {
    ...base,
    recommended: "baseline",
    reason: `${n} cannot be proven to create an error and the default lets \`${checkCmd}\` pass over them silently. That is too many to resolve at once; \`baseline\` accepts today's and fails only on new ones.`,
    nextSteps: [
      'Set "enforcement": "baseline" in callsign.config.json (ask the project owner).',
      `Run \`${formatCliCommand(runner, "baseline")}\` to record today's unproven throws in .callsign/baseline.json, and commit it.`,
      resolve.replace("Look at them", "Over time, look at them"),
    ],
  };
}

export async function init(root: string, namespace = "APP"): Promise<InitResult> {
  return (await initWithScan(root, namespace, { includeSource: false })).result;
}

/** Internal to setup: also returns the loaded config and initial scan snapshot. */
export async function initWithScan(
  root: string,
  namespace = "APP",
  options: { includeSource?: boolean } = {},
): Promise<{ result: InitResult; loaded: LoadedConfig; scan: ScanResult }> {
  let configCreated = false;
  let languages = detectLanguages(root);
  if (!existsSync(join(root, CONFIG_FILE))) {
    writeDefaultConfig(root, namespace, configFor(languages));
    configCreated = true;
  }
  const loaded = loadConfig(root);
  const scan = await scanProject(loaded, { includeSource: options.includeSource ?? true });
  if (!configCreated) {
    // An existing config decides what is covered: report that, not what a new one would do.
    const covered = new Set<string>();
    for (const f of scan.files) covered.add(languageOf(f.file)?.id ?? "javascript");
    for (const p of scan.problems) covered.add(languageOf(p.file)?.id ?? "javascript");
    languages = languages.map((l) => {
      const included = covered.has(l.id);
      return included === l.included ? l : { ...l, included, reason: included ? "covered by include in the config" : `not covered by include in the config (${l.reason})` };
    });
  }
  const summary = summarizeScan(loaded, scan);
  const { runner } = detectCliRunner(loaded.root);
  const advice = adviseEnforcement(summary, loaded.config.enforcement, runner);
  return {
    result: { configPath: CONFIG_FILE, configCreated, namespace: loaded.config.namespace, summary, advice, languages },
    loaded,
    scan,
  };
}

// ---------------------------------------------------------------- scan

export interface ScanSummary {
  filesAnalyzed: number;
  errorLocations: number;
  unidentified: number;
  identified: number;
  invalidIdentifiers: number;
  duplicates: number;
  sites: SiteView[];
  /** Locations that may raise errors but were not proven safe to transform. */
  ambiguous: AmbiguousSite[];
  /** Every throw statement scanned and what became of it. */
  throws: ThrowAccount[];
  throwSummary: ThrowSummary;
  problems: ScanProblem[];
}

function summarizeScan(loaded: LoadedConfig, scan: ScanResult): ScanSummary {
  const { identified, invalid, missing } = splitSites(scan, loaded.config.namespace);
  return {
    filesAnalyzed: scan.files.length,
    errorLocations: scan.sites.length,
    unidentified: missing.length,
    identified: identified.length,
    invalidIdentifiers: invalid.length,
    duplicates: findDuplicates(identified).length,
    sites: scan.sites.map(viewSite),
    ambiguous: scan.ambiguous,
    throws: scan.throws,
    throwSummary: summarizeThrows(scan.throws),
    problems: scan.problems,
  };
}

export async function scanSummary(loaded: LoadedConfig): Promise<ScanSummary> {
  return summarizeScan(loaded, await scanProject(loaded, { includeSource: false }));
}

export async function scanWithFailures(loaded: LoadedConfig): Promise<{ summary: ScanSummary; failures: FailureReport }> {
  const scan = await scanProject(loaded, { failures: true, includeSource: false });
  return { summary: summarizeScan(loaded, scan), failures: scan.failures! };
}

// ---------------------------------------------------------------- inspect / list

export interface InspectResult {
  code: string;
  status: "active" | "retired";
  kind: string | null;
  message: string | null;
  /**
   * For a template literal message with substitutions, its fixed text with `${…}` for each one
   * (`message` is null then). Read from the current source, so null for retired codes.
   */
  messagePattern: string | null;
  source: { file: string; line: number | null; column: number | null; symbol: string | null };
  /** False when the registry says active but the code was not found in source. */
  sourceVerified: boolean;
}

export function hasRegistry(loaded: LoadedConfig): boolean {
  return existsSync(registryPath(loaded.root, loaded.config.registry));
}

function readRegistryOrEmpty(loaded: LoadedConfig): Registry {
  return loadRegistry(registryPath(loaded.root, loaded.config.registry)) ?? emptyRegistry(loaded.config.namespace);
}

/**
 * Look up a code. Line numbers are resolved live from source (they are not
 * stored in the registry, so the registry does not churn on unrelated edits).
 */
export async function inspect(loaded: LoadedConfig, code: string): Promise<InspectResult | null> {
  const registry = readRegistryOrEmpty(loaded);
  const entry: RegistryEntry | undefined = registry.errors[code];
  if (!entry) return null;

  let site: ErrorSite | undefined;
  if (entry.status === "active") {
    try {
      const target = resolveInside(loaded.root, entry.file, "registry entry file");
      if (isSymlink(target)) throw new Error("symlink");
      const source = readFileSync(target, "utf8");
      const foreignIndex = languageOf(entry.file) ? buildForeignIndex([], loaded.config.errorClasses) : undefined;
      site = scanSource(entry.file, source, undefined, foreignIndex).sites.find((s) => s.code === code);
    } catch {
      // fall through to a full scan
    }
    // A single-file scan cannot resolve an error class or factory imported from another file (its kind,
    // message and messagePattern stay null), so fall back to the project scan, as `scan` would report it.
    if (!site || site.kind === null) site = (await scanProject(loaded, { includeSource: false })).sites.find((s) => s.code === code) ?? site;
  }

  return {
    code,
    status: entry.status,
    kind: site?.kind ?? entry.kind,
    message: site?.message ?? entry.message,
    messagePattern: site?.messagePattern ?? null,
    source: {
      file: site?.file ?? entry.file,
      line: site?.line ?? null,
      column: site?.column ?? null,
      symbol: site?.symbol ?? entry.symbol,
    },
    sourceVerified: site !== undefined,
  };
}

export interface ReleaseInspectResult {
  code: string;
  /** The manifest that was read. `path` is project-relative when inside the project. */
  manifest: { path: string; release: string; commit: string | null; namespace: string };
  /** Where the error was in that release. */
  released: { file: string; line: number; symbol: string | null; kind: string | null; message: string | null };
  /** Where the code is today, or null when it is not in the current registry. */
  current: InspectResult | null;
}

/**
 * Look up a code in a release manifest, so an error reported from an older
 * release maps to the file and line it had in that release. Also reports where
 * the code is today. Returns null when the manifest does not contain the code.
 */
export async function inspectRelease(
  loaded: LoadedConfig,
  code: string,
  manifestRef: string,
  options: { versionOnly?: boolean } = {},
): Promise<{ result: ReleaseInspectResult | null; manifest: ReleaseInspectResult["manifest"] }> {
  const path = locateManifest(loaded.root, manifestRef, options);
  const m = readManifest(path, loaded.root);
  const rel = relative(loaded.root, path).split(sep).join("/");
  const shownPath = rel.startsWith("..") || isAbsolute(rel) ? path : rel;
  const info = { path: shownPath, release: m.release, commit: m.commit, namespace: m.namespace };
  const released = m.errors[code];
  if (!released) return { result: null, manifest: info };
  const current = await inspect(loaded, code);
  return {
    manifest: info,
    result: {
      code,
      manifest: info,
      released: { file: released.file, line: released.line, symbol: released.symbol, kind: released.kind, message: released.message },
      current,
    },
  };
}

export interface ListEntry extends RegistryEntry {
  code: string;
}

export interface ListFilter {
  status?: "active" | "retired";
  file?: string;
  search?: string;
  symbol?: string;
  kind?: string;
  limit?: number;
}

export function list(loaded: LoadedConfig, filter: ListFilter = {}): ListEntry[] {
  const registry = readRegistryOrEmpty(loaded);
  const prefix = filter.file === undefined ? undefined : toPosix(filter.file).replace(/^\.\//, "");
  const search = filter.search === undefined || filter.search.length === 0 ? undefined : filter.search.toLowerCase();
  const symbol = filter.symbol === undefined || filter.symbol.length === 0 ? undefined : filter.symbol.toLowerCase();
  const kind = filter.kind === undefined || filter.kind.length === 0 ? undefined : filter.kind.toLowerCase();
  const entries = Object.keys(registry.errors)
    .sort()
    .map((code) => ({ code, ...registry.errors[code]! }))
    .filter((e) => !filter.status || e.status === filter.status)
    .filter((e) => !prefix || e.file.startsWith(prefix))
    .filter((e) => !symbol || (e.symbol !== null && e.symbol.toLowerCase().includes(symbol)))
    .filter((e) => !kind || (e.kind !== null && e.kind.toLowerCase() === kind))
    .filter(
      (e) =>
        !search ||
        [e.code, e.file, e.symbol, e.kind, e.message].some((v) => typeof v === "string" && v.toLowerCase().includes(search)),
    );
  return filter.limit === undefined ? entries : entries.slice(0, filter.limit);
}
