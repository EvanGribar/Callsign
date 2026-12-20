import { summarizeThrows, type ThrowAccount, type ThrowSummary } from "./throws.js";
import { existsSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isSymlink, resolveInside } from "./boundary.js";
import { CONFIG_FILE, ConfigError, loadConfig, writeDefaultConfig, type Enforcement as EnforcementLevel, type LoadedConfig } from "./config.js";
import { locateManifest, readManifest } from "./manifests.js";
import { emptyRegistry, findDuplicates, loadRegistry, registryPath, type Registry, type RegistryEntry } from "./registry.js";
import { discoverFiles, scanProject, scanSource, type AmbiguousSite, type ErrorSite, type ScanProblem } from "./scan.js";
import { languageOf } from "./languages/catalog.js";
import { buildForeignIndex } from "./languages/foreign.js";
import { splitSites, viewSite, type SiteView } from "./sites.js";
import { toPosix } from "./util.js";
import { configFor, detectLanguages, type LanguageUse } from "./languages/detect.js";
import { clearWorkspaceCache, findWorkspace } from "./workspaces.js";
import { WorkspaceRootError } from "./workspace-run.js";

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

export function adviseEnforcement(summary: ScanSummary, current: EnforcementLevel): InitAdvice {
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
  if (current !== "default") {
    return { ...base, recommended: current, reason: `${n} cannot be proven to create an error; \`${current}\` enforcement is already on, so \`callsign check\` reports them.`, nextSteps: [] };
  }
  const resolve = "Look at them with `callsign scan --json` (the `ambiguous` list and `throws` with outcome `ambiguous`), and make each provable: import the error class directly, add the package to `packageErrors`, or wrap it with `identify()`; or mark it `// callsign-ignore`.";
  if (unproven.length <= STRICT_MAX) {
    return {
      ...base,
      recommended: "strict",
      reason: `${n} cannot be proven to create an error and the default lets \`callsign check\` pass over them silently. There are few enough to resolve now, then \`strict\` keeps new ones from slipping in.`,
      nextSteps: [resolve, 'Set "enforcement": "strict" in callsign.config.json (ask the project owner), then run `callsign check`.'],
    };
  }
  return {
    ...base,
    recommended: "baseline",
    reason: `${n} cannot be proven to create an error and the default lets \`callsign check\` pass over them silently. That is too many to resolve at once; \`baseline\` accepts today's and fails only on new ones.`,
    nextSteps: [
      'Set "enforcement": "baseline" in callsign.config.json (ask the project owner).',
      "Run `callsign baseline` to record today's unproven throws in .callsign/baseline.json, and commit it.",
      resolve.replace("Look at them", "Over time, look at them"),
    ],
  };
}

/** Read a project name from package.json, pyproject.toml, or go.mod to derive a default namespace. */
export function suggestProjectName(root: string): string | null {
  const pkgPath = join(root, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: unknown };
      if (typeof pkg?.name === "string" && pkg.name) return pkg.name;
    } catch {}
  }
  const pyproject = join(root, "pyproject.toml");
  if (existsSync(pyproject)) {
    try {
      const text = readFileSync(pyproject, "utf8");
      const section = /^\[(?:project|tool\.poetry)\][ \t]*\r?$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(text)?.[1] ?? "";
      const name = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(section)?.[1];
      if (name) return name;
    } catch {}
  }
  const gomod = join(root, "go.mod");
  if (existsSync(gomod)) {
    try {
      const mod = /^\s*module\s+(\S+)/m.exec(readFileSync(gomod, "utf8"))?.[1];
      if (mod) {
        const parts = mod.replace(/^["']|["']$/g, "").split("/").filter(Boolean);
        const last = parts.at(-1);
        const seg = last && /^v\d+$/.test(last) ? parts.at(-2) : last;
        if (seg) return seg;
      }
    } catch {}
  }
  return null;
}

/** A valid namespace from a package name (`@acme/billing-api` -> `BILLINGAPI`), or null. */
export function suggestNamespace(packageName: string | null | undefined): string | null {
  const base = (packageName ?? "").replace(/^@[^/]+\//, "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const ns = base.replace(/^[0-9]+/, "").slice(0, 10);
  return ns.length >= 2 ? ns : null;
}

export interface InitOptions {
  /** Treat a workspace root as one project instead of asking for one config per package. */
  singleProject?: boolean;
}

export async function init(root: string, namespace?: string, options: InitOptions = {}): Promise<InitResult> {
  root = resolve(root);
  const ws = findWorkspace(root);
  if (ws && ws.root === root && ws.packages.length > 0 && !options.singleProject && !existsSync(join(root, CONFIG_FILE))) {
    const dirs = ws.packages.map((p) => `callsign --cwd ${p.dir} init --namespace ${suggestNamespace(p.name ?? basename(p.dir)) ?? "APP"}`);
    throw new WorkspaceRootError(
      `This is a workspace root with ${ws.packages.length} packages. Each package that throws errors gets its own namespace, so set them up one at a time (or pass --single-project to give the whole repository one namespace).`,
      dirs,
    );
  }
  let configCreated = false;
  let languages = detectLanguages(root);
  if (!existsSync(join(root, CONFIG_FILE))) {
    const resolvedNamespace = namespace ?? suggestNamespace(suggestProjectName(root)) ?? "APP";
    writeDefaultConfig(root, resolvedNamespace, configFor(languages));
    clearWorkspaceCache();
    configCreated = true;
  }
  const loaded = loadConfig(root);
  if (!configCreated && namespace !== undefined && namespace !== loaded.config.namespace) {
    throw new ConfigError(
      `${CONFIG_FILE} already uses namespace "${loaded.config.namespace}", which conflicts with --namespace "${namespace}"`,
      [`Remove --namespace to keep "${loaded.config.namespace}", or edit ${CONFIG_FILE} directly if you intend to change it before shipping codes.`],
    );
  }
  if (!configCreated) {
    // An existing config decides what is covered: report that, not what a new one would do.
    const covered = new Set((await discoverFiles(loaded)).map((f) => languageOf(f)?.id ?? "javascript"));
    languages = languages.map((l) => {
      const included = covered.has(l.id);
      return included === l.included ? l : { ...l, included, reason: included ? "covered by include in the config" : `not covered by include in the config (${l.reason})` };
    });
  }
  const summary = await scanSummary(loaded);
  const advice = adviseEnforcement(summary, loaded.config.enforcement);
  return { configPath: CONFIG_FILE, configCreated, namespace: loaded.config.namespace, summary, advice, languages };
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

export async function scanSummary(loaded: LoadedConfig): Promise<ScanSummary> {
  const scan = await scanProject(loaded);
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
    if (!site || site.kind === null) site = (await scanProject(loaded)).sites.find((s) => s.code === code) ?? site;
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

export function list(loaded: LoadedConfig, filter: { status?: "active" | "retired"; file?: string } = {}): ListEntry[] {
  const registry = readRegistryOrEmpty(loaded);
  const prefix = filter.file === undefined ? undefined : toPosix(filter.file).replace(/^\.\//, "");
  return Object.keys(registry.errors)
    .sort()
    .map((code) => ({ code, ...registry.errors[code]! }))
    .filter((e) => !filter.status || e.status === filter.status)
    .filter((e) => !prefix || e.file.startsWith(prefix));
}
