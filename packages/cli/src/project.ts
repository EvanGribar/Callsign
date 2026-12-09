import { summarizeThrows, type ThrowAccount, type ThrowSummary } from "./throws.js";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { isSymlink, resolveInside } from "./boundary.js";
import { CONFIG_FILE, loadConfig, writeDefaultConfig, type LoadedConfig } from "./config.js";
import { locateManifest, readManifest } from "./manifests.js";
import { emptyRegistry, findDuplicates, loadRegistry, registryPath, type Registry, type RegistryEntry } from "./registry.js";
import { scanProject, scanSource, type AmbiguousSite, type ErrorSite, type ScanProblem } from "./scan.js";
import { splitSites, viewSite, type SiteView } from "./sites.js";
import { toPosix } from "./util.js";

// ---------------------------------------------------------------- init

export interface InitResult {
  configPath: string;
  configCreated: boolean;
  namespace: string;
  summary: ScanSummary;
}

export async function init(root: string, namespace = "APP"): Promise<InitResult> {
  let configCreated = false;
  if (!existsSync(join(root, CONFIG_FILE))) {
    writeDefaultConfig(root, namespace);
    configCreated = true;
  }
  const loaded = loadConfig(root);
  const summary = await scanSummary(loaded);
  return { configPath: CONFIG_FILE, configCreated, namespace: loaded.config.namespace, summary };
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
      site = scanSource(entry.file, source).sites.find((s) => s.code === code);
    } catch {
      // fall through to a full scan
    }
    if (!site) site = (await scanProject(loaded)).sites.find((s) => s.code === code);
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
): Promise<{ result: ReleaseInspectResult | null; manifest: ReleaseInspectResult["manifest"] }> {
  const path = locateManifest(loaded.root, manifestRef);
  const m = readManifest(path);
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
