import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";
import { isInsideRoot, isSymlink, resolveInside } from "./boundary.js";
import { CONFIG_FILE, RUNTIME_MODULE, loadConfig, writeDefaultConfig, type LoadedConfig } from "./config.js";
import { resolveDuplicate, type DuplicateResolution } from "./duplicates.js";
import { locateManifest, readManifest } from "./manifests.js";
import { changedFiles } from "./changed.js";
import { fixHint, type FixHint } from "./hints.js";
import { isValidCode, mintCode, randomHex, type IdSource } from "./ids.js";
import {
  emptyRegistry,
  findDuplicates,
  loadRegistry,
  readRegistry,
  reconcile,
  registryPath,
  serializeRegistry,
  writeRegistry,
  type Duplicate,
  type Registry,
  type RegistryChange,
  type RegistryEntry,
} from "./registry.js";
import { scanProject, scanSource, type AmbiguousSite, type ErrorSite, type FileScan, type ScanProblem, type ScanResult } from "./scan.js";

/** Public, JSON-friendly view of a site (no byte offsets). */
export interface SiteView {
  file: string;
  line: number;
  column: number;
  symbol: string | null;
  kind: string | null;
  message: string | null;
  code: string | null;
}

export function viewSite(site: ErrorSite): SiteView {
  return {
    file: site.file,
    line: site.line,
    column: site.column,
    symbol: site.symbol,
    kind: site.kind,
    message: site.message,
    code: site.code,
  };
}

function splitSites(scan: ScanResult, namespace: string) {
  const identified = scan.sites.filter((s) => s.code !== null);
  const valid = identified.filter((s) => isValidCode(s.code!, namespace));
  const invalid = identified.filter((s) => !isValidCode(s.code!, namespace));
  const missing = scan.sites.filter((s) => s.code === null);
  return { identified, valid, invalid, missing };
}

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
    problems: scan.problems,
  };
}

// ---------------------------------------------------------------- generate

export interface GenerateOptions {
  dryRun?: boolean;
  /** Give copies of a duplicated code new codes when the original is clear from the registry. */
  fixDuplicates?: boolean;
  idSource?: IdSource;
}

export interface GenerateResult {
  dryRun: boolean;
  assigned: SiteView[];
  preserved: number;
  filesChanged: string[];
  skipped: { file: string; line: number; reason: string }[];
  /** Reported for review, never transformed. Does not make generate fail. */
  ambiguous: AmbiguousSite[];
  /**
   * Codes found in more than one place and not fixed by this run. `original`
   * is the location the registry identifies as the original (null when
   * ambiguous); `fixable` means `--fix-duplicates` would give the copies new codes.
   */
  duplicates: {
    code: string;
    sites: SiteView[];
    original: SiteView | null;
    copies: SiteView[];
    fixable: boolean;
    reason: string;
  }[];
  /** Copies given a new code by --fix-duplicates: `from` is the duplicated code, the site holds the new one. */
  recoded: (SiteView & { from: string })[];
  invalid: SiteView[];
  /** `resolvedConflict`: the registry had git merge conflict markers, and both sides were combined. */
  registry: { path: string; changed: boolean; changes: RegistryChange[]; resolvedConflict: boolean };
  problems: ScanProblem[];
}

function findPackageType(root: string, file: string): "module" | "commonjs" {
  let dir = dirname(join(root, file));
  const top = resolvePath(root);
  for (;;) {
    const pkg = join(dir, "package.json");
    if (existsSync(pkg)) {
      try {
        return JSON.parse(readFileSync(pkg, "utf8")).type === "module" ? "module" : "commonjs";
      } catch {
        return "commonjs";
      }
    }
    if (resolvePath(dir) === top || dirname(dir) === dir) return "commonjs";
    dir = dirname(dir);
  }
}

function importStatement(style: "esm" | "cjs", local: string): string {
  const spec = local === "identify" ? "identify" : style === "esm" ? `identify as ${local}` : `identify: ${local}`;
  return style === "esm"
    ? `import { ${spec} } from "${RUNTIME_MODULE}";`
    : `const { ${spec} } = require("${RUNTIME_MODULE}");`;
}

function moduleStyle(root: string, fs: FileScan): "esm" | "cjs" {
  if (fs.moduleKind !== "unknown") return fs.moduleKind;
  if (/\.(ts|tsx)$/.test(fs.file)) return "esm";
  return findPackageType(root, fs.file) === "module" ? "esm" : "cjs";
}

export async function generate(loaded: LoadedConfig, options: GenerateOptions = {}): Promise<GenerateResult> {
  const dryRun = options.dryRun ?? false;
  const { namespace } = loaded.config;
  const regPath = registryPath(loaded.root, loaded.config.registry);
  const { registry: previous, conflicted } = readRegistry(regPath);
  const scan = await scanProject(loaded);

  const result: GenerateResult = {
    dryRun,
    assigned: [],
    preserved: 0,
    filesChanged: [],
    skipped: [],
    ambiguous: scan.ambiguous,
    duplicates: [],
    recoded: [],
    invalid: [],
    registry: { path: loaded.config.registry, changed: false, changes: [], resolvedConflict: conflicted },
    problems: scan.problems,
  };

  // Refuse to modify anything if any file failed to parse: a partial scan could
  // retire identifiers that still exist in the unparseable file.
  if (scan.problems.length > 0) return result;

  const { identified, valid, invalid } = splitSites(scan, namespace);
  result.preserved = identified.length;
  result.invalid = invalid.map(viewSite);

  // Duplicates: decide which location is the original from the registry. With
  // --fix-duplicates, copies of a clearly identified original get new codes;
  // anything ambiguous is only reported.
  const resolutions = findDuplicates(valid).map((d: Duplicate) => resolveDuplicate(d, previous?.errors[d.code]));
  const copiesByFile = new Map<string, { site: ErrorSite; resolution: DuplicateResolution }[]>();
  if (options.fixDuplicates) {
    for (const r of resolutions) {
      for (const site of r.copies) {
        const list = copiesByFile.get(site.file) ?? [];
        list.push({ site, resolution: r });
        copiesByFile.set(site.file, list);
      }
    }
  }

  const taken = new Set<string>([...Object.keys(previous?.errors ?? {}), ...identified.map((s) => s.code!)]);
  const idSource = options.idSource ?? randomHex;
  const newSites: ErrorSite[] = [];
  /** Copies that were given a new code; their old (duplicated) site is dropped from `valid`. */
  const recodedOld = new Set<ErrorSite>();
  /** Copies that could not be rewritten; their duplicate stays unresolved. */
  const failedCopies = new Map<ErrorSite, string>();

  for (const fs of scan.files) {
    const pending = fs.sites.filter((s) => s.code === null);
    const copies = copiesByFile.get(fs.file) ?? [];
    if (pending.length === 0 && copies.length === 0) continue;

    let local = fs.identifyLocal;
    let needsImport = false;
    let wrappable: ErrorSite[] = [];
    if (pending.length > 0) {
      if (!local) {
        needsImport = true;
        local = ["identify", "callsignIdentify", "__callsignIdentify"].find((n) => fs.isNameFree(n)) ?? null;
      }
      if (!local) {
        needsImport = false;
        for (const s of pending) {
          result.skipped.push({ file: s.file, line: s.line, reason: "No unused name is available for identify() in this file" });
        }
      } else {
        // Sites where the file's identify binding is shadowed by a local declaration
        // cannot be wrapped safely; report them instead.
        for (const s of pending.filter((p) => !p.identifyUsable)) {
          result.skipped.push({
            file: s.file,
            line: s.line,
            reason: `\`${local}\` is shadowed by a local declaration here; rename it or wrap this error by hand`,
          });
        }
        wrappable = pending.filter((s) => s.identifyUsable);
        if (wrappable.length === 0) needsImport = false;
      }
    }

    // Copies: replace only the code inside the string literal, keeping its quotes.
    const recodable: ErrorSite[] = [];
    for (const { site } of copies) {
      const raw = site.codeStart !== null && site.codeEnd !== null ? fs.source.slice(site.codeStart, site.codeEnd) : "";
      if (raw.length === site.code!.length + 2 && raw.slice(1, -1) === site.code) recodable.push(site);
      else failedCopies.set(site, "The code is not written as a plain string literal; change it by hand");
    }
    if (wrappable.length === 0 && recodable.length === 0) continue;

    // Apply edits from the end of the file backwards so offsets stay valid.
    type Edit = { start: number; end: number; site: ErrorSite; text: (code: string) => string };
    const edits: Edit[] = [
      ...wrappable.map((site) => ({
        start: site.start,
        end: site.end,
        site,
        text: (code: string) => `${local}(${fs.source.slice(site.start, site.end)}, "${code}")`,
      })),
      ...recodable.map((site) => ({
        start: site.codeStart!,
        end: site.codeEnd!,
        site,
        text: (code: string) => {
          const quote = fs.source[site.codeStart!]!;
          return `${quote}${code}${quote}`;
        },
      })),
    ].sort((x, y) => y.start - x.start);

    let text = fs.source;
    const assignedHere: ErrorSite[] = [];
    const recodedHere: { from: ErrorSite; to: ErrorSite }[] = [];
    for (const edit of edits) {
      const code = mintCode(namespace, taken, idSource);
      text = `${text.slice(0, edit.start)}${edit.text(code)}${text.slice(edit.end)}`;
      if (edit.site.code === null) assignedHere.unshift({ ...edit.site, code });
      else recodedHere.unshift({ from: edit.site, to: { ...edit.site, code } });
    }
    if (needsImport) {
      const stmt = importStatement(moduleStyle(loaded.root, fs), local!);
      // Import goes before all sites (or after directives/imports, which precede them).
      text =
        text.slice(0, fs.importInsertAt) + fs.importInsertPrefix + stmt + fs.importInsertSuffix + text.slice(fs.importInsertAt);
    }

    const undo = (reason: string) => {
      for (const s of wrappable) result.skipped.push({ file: s.file, line: s.line, reason });
      for (const s of recodable) failedCopies.set(s, reason);
      for (const s of assignedHere) taken.delete(s.code!);
      for (const r of recodedHere) taken.delete(r.to.code!);
    };

    // Safety net: the result must still parse and contain exactly the codes we expect.
    try {
      const check = scanSource(fs.file, text, scan.index);
      const codesAfter = check.sites.filter((s) => s.code !== null).map((s) => s.code!).sort();
      const expected = [
        ...fs.sites.filter((s) => s.code !== null && !recodable.includes(s)).map((s) => s.code!),
        ...assignedHere.map((s) => s.code!),
        ...recodedHere.map((r) => r.to.code!),
      ].sort();
      if (check.sites.length !== fs.sites.length || codesAfter.join() !== expected.join()) {
        throw new Error("instrumented output did not round-trip");
      }
    } catch (err) {
      undo(`Unsafe transformation: ${(err as Error).message}`);
      continue;
    }

    const target = join(loaded.root, fs.file);
    if (isSymlink(target) || !isInsideRoot(loaded.root, target)) {
      undo("File is a symlink or resolves outside the project root");
      continue;
    }
    if (!dryRun) writeFileSync(target, text);
    result.filesChanged.push(fs.file);
    newSites.push(...assignedHere, ...recodedHere.map((r) => r.to));
    result.assigned.push(...assignedHere.map(viewSite));
    for (const r of recodedHere) {
      recodedOld.add(r.from);
      result.recoded.push({ from: r.from.code!, ...viewSite(r.to) });
    }
  }

  // Report every duplicate that is not fully fixed, with Callsign's reading of it.
  for (const r of resolutions) {
    const unfixed = r.copies.filter((s) => !recodedOld.has(s));
    if (options.fixDuplicates && r.original && unfixed.length === 0) continue;
    const failures = unfixed.map((s) => failedCopies.get(s)).filter((x): x is string => x !== undefined);
    result.duplicates.push({
      code: r.code,
      sites: r.sites.map(viewSite),
      original: r.original ? viewSite(r.original) : null,
      copies: r.copies.map(viewSite),
      fixable: r.original !== null,
      reason: failures.length ? `${r.reason}. Could not rewrite a copy: ${failures[0]}` : r.reason,
    });
  }

  const { registry, changes } = reconcile(
    namespace,
    [...valid.filter((s) => !recodedOld.has(s)), ...newSites],
    previous,
  );
  result.registry.changes = changes;
  const serialized = serializeRegistry(registry);
  const current = existsSync(regPath) ? readFileSync(regPath, "utf8") : null;
  result.registry.changed = current !== serialized;
  if (!dryRun) writeRegistry(regPath, registry);
  return result;
}

// ---------------------------------------------------------------- check

export type CheckIssueType =
  | "parse-error"
  | "missing-identifier"
  | "duplicate-identifier"
  | "invalid-identifier"
  | "registry-missing"
  | "registry-invalid"
  | "registry-conflict"
  | "registry-out-of-date";

export interface CheckIssue {
  type: CheckIssueType;
  message: string;
  file?: string;
  line?: number;
  code?: string;
  /** How to fix this issue, for agents. */
  fix: FixHint;
}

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
  summary: { filesAnalyzed: number; errorLocations: number; identified: number };
  scope: CheckScope;
}

export interface CheckOptions {
  /** Only report issues in files changed since this git revision (`true` = since HEAD). */
  changed?: string | true;
}

export async function check(loaded: LoadedConfig, options: CheckOptions = {}): Promise<CheckResult> {
  const { namespace } = loaded.config;
  const issues: Omit<CheckIssue, "fix">[] = [];
  const scan = await scanProject(loaded);
  for (const p of scan.problems) issues.push({ type: "parse-error", file: p.file, message: p.message });

  const { identified, valid, invalid, missing } = splitSites(scan, namespace);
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
      issues.push({
        type: "duplicate-identifier",
        file: s.file,
        line: s.line,
        code: d.code,
        message: `Duplicate identifier: ${d.code}`,
      });
    }
  }

  const regPath = registryPath(loaded.root, loaded.config.registry);
  let previous: Registry | null = null;
  let registryOk = true;
  try {
    const read = readRegistry(regPath);
    previous = read.registry;
    if (read.conflicted) {
      issues.push({
        type: "registry-conflict",
        file: loaded.config.registry,
        message: "Registry has git merge conflict markers",
      });
    }
  } catch (err) {
    registryOk = false;
    const details = (err as { details?: string[] }).details ?? [];
    issues.push({
      type: "registry-invalid",
      file: loaded.config.registry,
      message: [(err as Error).message, ...details].join("; "),
    });
  }

  if (registryOk && scan.problems.length === 0) {
    if (!previous && valid.length > 0) {
      issues.push({ type: "registry-missing", file: loaded.config.registry, message: "Registry file does not exist" });
    } else {
      if (previous && previous.namespace !== namespace) {
        issues.push({
          type: "registry-invalid",
          file: loaded.config.registry,
          message: `Registry namespace ${previous.namespace} does not match config namespace ${namespace}`,
        });
      }
      const { changes } = reconcile(namespace, valid, previous ?? emptyRegistry(namespace));
      const firstSite = new Map<string, ErrorSite>();
      for (const s of [...valid].sort((a, b) => (a.file === b.file ? a.start - b.start : a.file < b.file ? -1 : 1))) {
        if (!firstSite.has(s.code!)) firstSite.set(s.code!, s);
      }
      for (const c of changes) {
        const detail =
          c.change === "added"
            ? "is in source but not in the registry"
            : c.change === "retired"
              ? "is registered as active but no longer in source"
              : c.change === "reactivated"
                ? "is registered as retired but is in source"
                : `has changed (${c.fields?.join(", ")})`;
        // Point at the source location, or for a retired code, at the file the registry last named.
        const site = firstSite.get(c.code);
        const where = site ? { file: site.file, line: site.line } : { file: previous?.errors[c.code]?.file };
        issues.push({ type: "registry-out-of-date", ...where, code: c.code, message: `${c.code} ${detail}` });
      }
    }
  }

  const registryFile = loaded.config.registry.replace(/\\/g, "/").replace(/^\.\//, "");
  let reported = issues;
  let scope: CheckScope = { mode: "full", base: null, fallbackReason: null };
  if (options.changed !== undefined) {
    const changed = changedFiles(loaded.root, options.changed === true ? undefined : options.changed);
    if (!changed.ok) {
      scope = { mode: "full", base: changed.base, fallbackReason: changed.reason };
    } else if (changed.files.includes(CONFIG_FILE)) {
      // Changing include/exclude or the namespace can affect any file.
      scope = { mode: "full", base: changed.base, fallbackReason: `${CONFIG_FILE} changed` };
    } else {
      const files = new Set(changed.files);
      const registryChanged = files.has(registryFile);
      reported = issues.filter(
        (i) =>
          // Problems that make the whole result unreliable are always reported.
          i.type === "parse-error" ||
          i.type === "registry-invalid" ||
          i.type === "registry-conflict" ||
          i.type === "registry-missing" ||
          (registryChanged && i.type === "registry-out-of-date") ||
          i.file === undefined ||
          files.has(i.file),
      );
      scope = { mode: "changed", base: changed.base, changedFiles: changed.files, hiddenIssues: issues.length - reported.length };
    }
  }

  const withFixes = reported.map((i) => ({ ...i, fix: fixHint(i, registryFile) }));
  return {
    ok: withFixes.length === 0,
    autoFixable: withFixes.length > 0 && withFixes.every((i) => i.fix.autoFixable),
    issues: withFixes,
    summary: { filesAnalyzed: scan.files.length, errorLocations: scan.sites.length, identified: identified.length },
    scope,
  };
}

// ---------------------------------------------------------------- inspect / list

export interface InspectResult {
  code: string;
  status: "active" | "retired";
  kind: string | null;
  message: string | null;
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
  const prefix = filter.file?.split("\\").join("/").replace(/^\.\//, "");
  return Object.keys(registry.errors)
    .sort()
    .map((code) => ({ code, ...registry.errors[code]! }))
    .filter((e) => !filter.status || e.status === filter.status)
    .filter((e) => !prefix || e.file.startsWith(prefix));
}

// ---------------------------------------------------------------- manifest

export interface Manifest {
  schemaVersion: number;
  namespace: string;
  release: string;
  commit: string | null;
  errors: Record<
    string,
    { file: string; line: number; symbol: string | null; kind: string | null; message: string | null }
  >;
}

export class ManifestError extends Error {
  constructor(readonly issues: CheckIssue[]) {
    super(`Cannot build a release manifest: the project has ${issues.length} consistency issue(s). Run \`callsign check\`.`);
    this.name = "ManifestError";
  }
}

/**
 * Snapshot active identifiers with their source locations for a release.
 * Refuses to run unless `check` passes, so a manifest never records
 * unregistered, duplicated or stale identifiers.
 */
export async function manifest(loaded: LoadedConfig, release: string): Promise<Manifest> {
  const result = await check(loaded);
  if (!result.ok) throw new ManifestError(result.issues);

  const scan = await scanProject(loaded);
  const registry = readRegistryOrEmpty(loaded);
  const errors: Manifest["errors"] = {};
  for (const s of [...scan.sites].sort((a, b) => a.code!.localeCompare(b.code!))) {
    const entry = registry.errors[s.code!]!;
    errors[s.code!] = { file: s.file, line: s.line, symbol: entry.symbol, kind: entry.kind, message: entry.message };
  }
  let commit: string | null = null;
  try {
    commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: loaded.root, stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
  } catch {
    commit = null;
  }
  return { schemaVersion: 1, namespace: loaded.config.namespace, release, commit, errors };
}
