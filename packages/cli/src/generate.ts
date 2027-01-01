import { ancestorsAt, collectMarks } from "./failure-marks.js";
import { summarizeThrows, type ThrowSummary } from "./throws.js";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { atomicWrite } from "./atomic-write.js";
import { dirname, join, resolve as resolvePath } from "node:path";
import { isInsideRoot, isSymlink } from "./boundary.js";
import { stagedFiles, type StagedFiles } from "./changed.js";
import { ConfigError, LEGACY_RUNTIME_MODULE, RUNTIME_MODULE, type LoadedConfig } from "./config.js";
import { matchesTargetPaths, resolveTargetPaths } from "./target-paths.js";
import { resolveDuplicate, type DuplicateResolution } from "./duplicates.js";
import type { ErrorIndex } from "./errors.js";
import { findReuses, retiredHistory } from "./integrity.js";
import { mintCode, randomHex, type IdSource } from "./ids.js";
import { restorableCodes } from "./restore.js";
import { findDuplicates, readRegistry, reconcile, RegistryError, registryPath, serializeRegistry, type ReadRegistry, type RegistryChange } from "./registry.js";
import { parseAst } from "./parse-options.js";
import { scanProject, scanSource, type AmbiguousSite, type ErrorSite, type FileScan, type ScanProblem, type ScanResult } from "./scan.js";
import { splitSites, viewSite, type SiteView } from "./sites.js";
import { groupBy } from "./util.js";
import { languageOf } from "./languages/catalog.js";
import type { ForeignIndex } from "./languages/foreign.js";

export type GenerateScope =
  | { mode: "full" }
  | { mode: "staged"; stagedFiles: string[] }
  | { mode: "paths"; paths: string[] };

export interface GenerateOptions {
  dryRun?: boolean;
  /** Give copies of a duplicated code new codes when the original is clear from the registry. */
  fixDuplicates?: boolean;
  /** Give errors that carry a retired code of a different error a new code. */
  fixReused?: boolean;
  /** Only instrument files staged in the git index. */
  staged?: boolean;
  /** Only instrument the given project-relative files or directories. */
  paths?: string[];
  /** With `staged`: the answer already computed for this project (a workspace asks git once per repository). */
  stagedResult?: StagedFiles;
  /** Already-resolved project-relative target paths (internal, used by workspace routing). */
  resolvedPaths?: string[];
  idSource?: IdSource;
}

type Skipped = { file: string; line: number; reason: string };

/** Shown with every `--dry-run`: the codes it lists are random previews. */
export const PROVISIONAL_NOTICE =
  "These codes are provisional previews. A real `callsign generate` mints new random codes, so do not quote, document or commit the ones shown here.";

export interface GenerateResult {
  dryRun: boolean;
  scope: GenerateScope;
  /** True with --dry-run: every code in `assigned`, `recoded` and `registry.changes` is a provisional preview, not the code a real run assigns. */
  provisional: boolean;
  /** `PROVISIONAL_NOTICE` when `provisional`, otherwise null. */
  provisionalNotice: string | null;
  assigned: (SiteView & { provisional: boolean })[];
  /** Errors that lost their code in an edit and were given the same code back (see restore.ts). Real codes, also with --dry-run. */
  restored: SiteView[];
  preserved: number;
  filesChanged: string[];
  skipped: Skipped[];
  /** Reported for review, never transformed. Does not make generate fail. */
  ambiguous: AmbiguousSite[];
  /**
   * Every throw statement scanned, as found before this run: `unregistered` are the ones that
   * needed a code (the ones in `assigned`, or that would be with --dry-run).
   */
  throwSummary: ThrowSummary;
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
  recoded: (SiteView & { from: string; provisional: boolean })[];
  invalid: SiteView[];
  /** Errors carrying a code that was retired from a different error. They keep it unless `--fix-reused`, and the retired record is never overwritten. */
  reused: (SiteView & { reason?: string })[];
  /** Errors given a new code by --fix-reused: `from` is the retired code they carried. */
  recodedReused: (SiteView & { from: string; provisional: boolean })[];
  /** `resolvedConflict`: the registry had git merge conflict markers, and both sides were combined. */
  registry: { path: string; changed: boolean; changes: RegistryChange[]; resolvedConflict: boolean };
  problems: ScanProblem[];
}

// ---------------------------------------------------------------- import style

/**
 * Per-directory caches for package.json lookups: every file in a directory lives in the same
 * package, so scanning thousands of files must not re-walk the directory tree for each one.
 */
interface PackageCaches {
  types: Map<string, "module" | "commonjs">;
  runtimeModules: Map<string, string>;
}

function findPackageType(root: string, file: string, cache: Map<string, "module" | "commonjs">): "module" | "commonjs" {
  const start = dirname(join(root, file));
  const cached = cache.get(start);
  if (cached !== undefined) return cached;
  let result: "module" | "commonjs" = "commonjs";
  let dir = start;
  const top = resolvePath(root);
  const visited: string[] = [];
  for (;;) {
    const hit = cache.get(dir);
    if (hit !== undefined) {
      result = hit;
      break;
    }
    visited.push(dir);
    const pkg = join(dir, "package.json");
    if (existsSync(pkg)) {
      try {
        result = JSON.parse(readFileSync(pkg, "utf8")).type === "module" ? "module" : "commonjs";
      } catch {
        result = "commonjs";
      }
      break;
    }
    if (resolvePath(dir) === top || dirname(dir) === dir) break;
    dir = dirname(dir);
  }
  for (const v of visited) cache.set(v, result);
  return result;
}

function moduleStyle(root: string, fs: FileScan, caches: PackageCaches): "esm" | "cjs" {
  if (/\.cts$/.test(fs.file)) return "esm";
  if (fs.moduleKind !== "unknown") return fs.moduleKind;
  if (/\.(ts|tsx)$/.test(fs.file)) return "esm";
  return findPackageType(root, fs.file, caches.types) === "module" ? "esm" : "cjs";
}

/**
 * Where a new `identify` import comes from: the runtime's Next.js entry when the project depends on
 * `next` (its `identify` also lets the code reach `error.tsx` in production), else the core runtime.
 * Both `identify`s are the same to Callsign, so a project can change the import later without any
 * code changing.
 */
function runtimeModuleFor(root: string, file: string, cache: Map<string, string>): string {
  const start = dirname(join(root, file));
  const cached = cache.get(start);
  if (cached !== undefined) return cached;
  // Every package.json from the file's package up to the project root counts (`next` may be declared
  // in apps/web/package.json while the single config sits at the monorepo root).
  const top = resolvePath(root);
  let hasNext = false;
  let usesCurrent = false;
  let usesLegacy = false;
  for (let dir = start; ; dir = dirname(dir)) {
    const hit = cache.get(dir);
    if (hit !== undefined && dir === start) {
      return hit;
    }
    try {
      const path = join(dir, "package.json");
      if (existsSync(path)) {
        const pkg = JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, string> | undefined>;
        if (["dependencies", "devDependencies", "peerDependencies"].some((f) => pkg[f]?.next !== undefined)) hasNext = true;
        const fields = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
        if (fields.some((f) => pkg[f]?.[RUNTIME_MODULE] !== undefined)) usesCurrent = true;
        if (fields.some((f) => pkg[f]?.[LEGACY_RUNTIME_MODULE] !== undefined)) usesLegacy = true;
      }
    } catch {
      // An unreadable package.json says nothing about dependencies.
    }
    if (resolvePath(dir) === top || dirname(dir) === dir) break;
  }
  const base = usesLegacy && !usesCurrent ? LEGACY_RUNTIME_MODULE : RUNTIME_MODULE;
  const result = hasNext ? `${base}/next` : base;
  cache.set(start, result);
  return result;
}

function importStatement(style: "esm" | "cjs", local: string, module: string): string {
  const spec = local === "identify" ? "identify" : style === "esm" ? `identify as ${local}` : `identify: ${local}`;
  return style === "esm" ? `import { ${spec} } from "${module}";` : `const { ${spec} } = require("${module}");`;
}

// ---------------------------------------------------------------- planning one file

interface WrapPlan {
  /** The name identify() has (or will have) in this file; null when none is free. */
  local: string | null;
  needsImport: boolean;
  /** Unidentified sites that can be wrapped in identify(). */
  wrappable: ErrorSite[];
  /** Unidentified `// callsign:failure` marks: the identifier is written into the comment. */
  marks: ErrorSite[];
  skipped: Skipped[];
}

/** Which unidentified sites in a file can be wrapped, and under which identify() name. */
function planWraps(fs: FileScan): WrapPlan {
  const marks = fs.sites.filter((s) => s.code === null && s.type === "failure-site");
  const pending = fs.sites.filter((s) => s.code === null && s.type !== "failure-site");
  if (pending.length === 0) return { local: fs.identifyLocal, needsImport: false, wrappable: [], marks, skipped: [] };
  if (fs.language !== undefined) {
    // Another language: its detector decided how to wrap and import (see languages/native).
    if (!fs.instrument) {
      const reason = "Callsign reads only annotations in this language; mark the failure with a callsign:failure comment";
      return { local: null, needsImport: false, wrappable: [], marks, skipped: pending.map((s) => ({ file: s.file, line: s.line, reason })) };
    }
    return { local: "identify", needsImport: fs.instrument.importEdit !== null, wrappable: pending, marks, skipped: [] };
  }
  const local = fs.identifyLocal ?? ["identify", "callsignIdentify", "__callsignIdentify"].find((n) => fs.isNameFree(n)) ?? null;
  if (!local) {
    const reason = "No unused name is available for identify() in this file";
    return { local, needsImport: false, wrappable: [], marks, skipped: pending.map((s) => ({ file: s.file, line: s.line, reason })) };
  }
  // Sites where the file's identify binding is shadowed by a local declaration
  // cannot be wrapped safely; report them instead.
  const skipped = pending
    .filter((s) => !s.identifyUsable)
    .map((s) => ({
      file: s.file,
      line: s.line,
      reason: `\`${local}\` is shadowed by a local declaration here; rename it or wrap this error by hand`,
    }));
  const wrappable = pending.filter((s) => s.identifyUsable);
  return { local, needsImport: !fs.identifyLocal && wrappable.length > 0, wrappable, marks, skipped };
}

/** Copies whose code is a plain string literal can be recoded in place; others are reported. */
function splitCopies(fs: FileScan, copies: ErrorSite[]): { recodable: ErrorSite[]; failed: Map<ErrorSite, string> } {
  const recodable: ErrorSite[] = [];
  const failed = new Map<ErrorSite, string>();
  for (const site of copies) {
    const raw = site.codeStart !== null && site.codeEnd !== null ? fs.source.slice(site.codeStart, site.codeEnd) : "";
    if (site.type === "failure-site" && raw === site.code) recodable.push(site);
    else if (site.type === "failure-site") failed.set(site, "The identifier in the comment could not be located; change it by hand");
    else if (raw.length === site.code!.length + 2 && raw.slice(1, -1) === site.code) recodable.push(site);
    else failed.set(site, "The code is not written as a plain string literal; change it by hand");
  }
  return { recodable, failed };
}

export interface SourceEdit {
  start: number;
  end: number;
  newText: string;
}

interface Rewrite {
  /** Shown codes that could not be updated, with the reason (the recode itself still happened). */
  notes: { site: ErrorSite; reason: string }[];
  text: string;
  /** Non-overlapping edits in original source coordinates (sorted ascending by offset). */
  sourceEdits: SourceEdit[];
  assigned: ErrorSite[];
  recoded: { from: ErrorSite; to: ErrorSite }[];
  freshBranches?: ReadonlySet<number>;
}


const FUNCTION_NODES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod", "ClassPrivateMethod"]);

/**
 * Where the code of a failure mark is shown to the user: the exact code written inside a string or
 * template in the function that holds the mark (`return show("Error", "APP-1A2B3C4D", e)`). When a
 * copy of a marked failure gets a new code, these must follow it, or the copy would show the
 * original's code.
 *
 * Only exact matches inside string and template text of the innermost function around the mark are
 * rewritten. Anything ambiguous is refused, and nothing is rewritten, so the shown code and the mark
 * never end up half-updated: several marks in one function, or the code appearing inside a nested
 * function. The reason is returned so `generate` can report it.
 */
function shownCodeRanges(
  file: string,
  source: string,
  markStart: number,
  code: string,
  excluded: { start: number; end: number }[] = [],
): { ranges: { start: number; end: number }[]; refused: string | null } {
  const none = { ranges: [], refused: null };
  // Other languages: the mark's code is rewritten, any copy of it shown in a message is not.
  if (languageOf(file)) return none;
  let ast;
  try {
    ast = parseAst(file, source);
  } catch {
    return none;
  }
  const path = ancestorsAt(ast.program, markStart) as { type: string; start: number; end: number }[];
  const fn = [...path].reverse().find((n) => FUNCTION_NODES.has(n.type));
  if (!fn) return none;
  const marks = collectMarks(ast.comments, source).filter((m) => m.start >= fn.start && m.end <= fn.end);
  const re = new RegExp(`(?<![A-Za-z0-9-])${code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9-])`, "g");
  const ranges: { start: number; end: number }[] = [];
  let nested = false;
  const walk = (n: unknown, inNested: boolean): void => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) return n.forEach((c) => walk(c, inNested));
    const node = n as { type?: string; start?: number; end?: number; [k: string]: unknown };
    if (node.type === "StringLiteral" || node.type === "TemplateElement" || node.type === "JSXText") {
      if (excluded.some((span) => node.start! < span.end && node.end! > span.start)) return;
      const text = source.slice(node.start!, node.end!);
      for (const m of text.matchAll(re)) {
        if (inNested) nested = true;
        else ranges.push({ start: node.start! + m.index!, end: node.start! + m.index! + code.length });
      }
      return;
    }
    const entering = node !== (fn as unknown) && typeof node.type === "string" && FUNCTION_NODES.has(node.type);
    for (const key of Object.keys(node)) {
      if (key === "loc" || key === "extra" || key.endsWith("Comments")) continue;
      walk(node[key], inNested || entering);
    }
  };
  walk(fn, false);
  if (ranges.length === 0 && !nested) return none;
  if (marks.length > 1) return { ranges: [], refused: `the function holds ${marks.length} failure marks, so it is unclear which one the code belongs to` };
  if (nested) return { ranges: [], refused: "the code also appears inside a nested function, which is not rewritten" };
  return { ranges, refused: null };
}

/**
 * Wrap `wrappable` sites in identify() with new codes, replace the code of
 * `recodable` copies (keeping their quotes), and add the import if needed.
 * Edits are applied from the end of the file backwards so offsets stay valid.
 */
function rewrite(fs: FileScan, plan: WrapPlan, recodable: ErrorSite[], mint: (site: ErrorSite) => string, root: string, caches: PackageCaches): Rewrite {
  /**
   * `rank` orders edits that start at the same offset (lower runs first; the edits run from the end
   * of the file backwards, so a later edit lands in front of an earlier one): replacements, then
   * wrap openers, marks, wrap closers, the import.
   */
  type Edit = { start: number; end: number; rank: number; site: ErrorSite; text: (code: string) => string; shown?: boolean; track?: boolean };
  const notes: Rewrite["notes"] = [];
  // For JS/TS, a wrap is two zero-width insertions around the site so nested edits inside the
  // site are kept. Other languages rewrite through their own instrument (which may change the form,
  // e.g. Ruby's `raise "x"` -> `Callsign.identify(RuntimeError.new("x"), ...)`).
  const wraps: Edit[] = fs.instrument
    ? plan.wrappable.map((site) => ({
        start: site.start,
        end: site.end,
        rank: 1,
        site,
        track: true,
        text: (code: string) => fs.instrument!.wrap(site.wrapText ?? fs.source.slice(site.start, site.end), code),
      }))
    : plan.wrappable.flatMap((site) => [
        { start: site.start, end: site.start, rank: 1, site, text: () => `${plan.local}(` },
        { start: site.end, end: site.end, rank: 3, site, text: (code: string) => `, "${code}")`, track: true },
      ]);
  const identifiedCodeSpans = fs.sites
    .filter((site) => site.type !== "failure-site" && site.codeStart !== null && site.codeEnd !== null)
    .map((site) => ({ start: site.codeStart!, end: site.codeEnd! }));
  const edits: (Edit | { start: number; statement: string })[] = [
    ...wraps,
    ...plan.marks.map((site) => {
      const comment = fs.source.slice(site.start, site.end);
      const marker = /callsign:failure(?:\[[^\]\n]*\])?/.exec(comment)!;
      const insertAt = site.start + marker.index + marker[0].length;
      // Text stuck to the marker (`failure[user-facing]Label`) must stay apart from the new code.
      const valueEnd = site.end - (comment.startsWith("/*") ? 2 : 0);
      const next = fs.source[insertAt];
      const stuck = insertAt < valueEnd && next !== undefined && !/\s/.test(next);
      return { start: insertAt, end: insertAt, rank: 2, site, text: (code: string) => ` ${code}${stuck ? " " : ""}`, track: true };
    }),
    ...recodable.map((site) => ({
      start: site.codeStart!,
      end: site.codeEnd!,
      rank: 0,
      site,
      track: true,
      text: (code: string) => {
        if (site.type === "failure-site") return code;
        const quote = fs.source[site.codeStart!]!;
        return `${quote}${code}${quote}`;
      },
    })),
    // The copy's code, wherever the old one is shown to the user in the same function.
    ...recodable
      .filter((site) => site.type === "failure-site")
      .flatMap((site) => {
        const shown = shownCodeRanges(fs.file, fs.source, site.start, site.code!, identifiedCodeSpans);
        if (shown.refused) notes.push({ site, reason: shown.refused });
        return shown.ranges.map((r) => ({ ...r, rank: 0, site, text: (code: string) => code, shown: true }));
      }),
  ];
  // Imports can follow executable statements. Apply every edit in original source coordinates.
  if (plan.needsImport && fs.instrument?.importEdit) {
    edits.push({ start: fs.instrument.importEdit.at, statement: fs.instrument.importEdit.text });
  } else if (plan.needsImport) {
    const stmt = importStatement(moduleStyle(root, fs, caches), plan.local!, runtimeModuleFor(root, fs.file, caches.runtimeModules));
    edits.push({ start: fs.importInsertAt, statement: fs.importInsertPrefix + stmt + fs.importInsertSuffix });
  }
  // Backwards by offset. At one offset: replacements first, openers (inner before outer, so the outer
  // ends up in front), marks, closers (outer before inner, so the inner closes first), then the import.
  const rankOf = (e: Edit | { start: number; statement: string }) => ("statement" in e ? 4 : e.rank);
  edits.sort((x, y) => {
    if (y.start !== x.start) return y.start - x.start;
    const rx = rankOf(x);
    const ry = rankOf(y);
    if (rx !== ry) return rx - ry;
    if ("statement" in x || "statement" in y) return 0;
    return rx === 1 ? x.site.end - y.site.end : rx === 3 ? x.site.start - y.site.start : 0;
  });

  const assigned: ErrorSite[] = [];
  const recoded: Rewrite["recoded"] = [];
  const minted = new Map<ErrorSite, string>();
  const reversedEdits: SourceEdit[] = [];
  const recordEdit = (start: number, end: number, newText: string): void => {
    const prev = reversedEdits[reversedEdits.length - 1];
    if (prev && prev.start === start && prev.end === end && start === end) {
      // Applying backwards: a later zero-width insertion at the same offset lands in front of the earlier one.
      prev.newText = newText + prev.newText;
    } else {
      reversedEdits.push({ start, end, newText });
    }
  };
  const origFresh = fs.freshBranches;
  const shiftedFresh = origFresh?.length ? [...origFresh] : undefined;
  const shiftFresh = (editStart: number, editEnd: number, replacementLength: number) => {
    if (!shiftedFresh || !origFresh) return;
    const delta = replacementLength - (editEnd - editStart);
    if (delta === 0) return;
    for (let i = 0; i < origFresh.length; i++) {
      if (editStart <= origFresh[i]!) shiftedFresh[i]! += delta;
    }
  };
  for (const edit of edits) {
    if ("statement" in edit) {
      recordEdit(edit.start, edit.start, edit.statement);
      shiftFresh(edit.start, edit.start, edit.statement.length);
      continue;
    }
    const code = minted.get(edit.site) ?? mint(edit.site);
    minted.set(edit.site, code);
    if (edit.shown) {
      recordEdit(edit.start, edit.end, code);
      shiftFresh(edit.start, edit.end, code.length);
      continue;
    }
    const replacement = edit.text(code);
    recordEdit(edit.start, edit.end, replacement);
    shiftFresh(edit.start, edit.end, replacement.length);
    if (!edit.track) continue; // a wrap's opener: the closer records the site
    if (edit.site.code === null) assigned.unshift({ ...edit.site, code });
    else recoded.unshift({ from: edit.site, to: { ...edit.site, code } });
  }
  const sourceEdits = reversedEdits.reverse();
  let text: string;
  if (sourceEdits.length === 0) {
    text = fs.source;
  } else {
    const parts: string[] = [];
    let cursor = 0;
    for (const edit of sourceEdits) {
      if (edit.start > cursor) parts.push(fs.source.slice(cursor, edit.start));
      parts.push(edit.newText);
      cursor = edit.end;
    }
    if (cursor < fs.source.length) parts.push(fs.source.slice(cursor));
    text = parts.join("");
  }
  return {
    text,
    sourceEdits,
    assigned,
    recoded,
    notes,
    ...(shiftedFresh ? { freshBranches: new Set(shiftedFresh) } : {}),
  };
}

/** Safety net: the rewritten file must still parse and contain exactly the codes we expect. Throws otherwise. */
function verifyRewrite(fs: FileScan, out: Rewrite, recodable: ErrorSite[], index: ErrorIndex, foreignIndex: ForeignIndex): void {
  const after = scanSource(fs.file, out.text, index, foreignIndex, out.freshBranches);
  const codesAfter = after.sites.filter((s) => s.code !== null).map((s) => s.code!).sort();
  const recodableSet = recodable.length > 0 ? new Set(recodable) : null;
  const expected = [
    ...fs.sites.filter((s) => s.code !== null && !recodableSet?.has(s)).map((s) => s.code!),
    ...out.assigned.map((s) => s.code!),
    ...out.recoded.map((r) => r.to.code!),
  ].sort();
  if (after.sites.length !== fs.sites.length || codesAfter.join() !== expected.join()) {
    throw new Error("instrumented output did not round-trip");
  }
}

export interface FileRewritePlan {
  text: string;
  edits: SourceEdit[];
  assigned: ErrorSite[];
  recoded: { from: ErrorSite; to: ErrorSite }[];
}

/**
 * Plan and verify source edits for a single file (used by the LSP server for quick fixes and
 * `source.fixAll`). Returns null when nothing can be safely rewritten.
 */
export function planFileRewrite(
  fs: FileScan,
  root: string,
  options: {
    wrapSites?: ErrorSite[];
    markSites?: ErrorSite[];
    recodeSites?: ErrorSite[];
    mint: (site: ErrorSite) => string;
    index: ErrorIndex;
    foreignIndex: ForeignIndex;
  },
): FileRewritePlan | null {
  const fullPlan = planWraps(fs);
  const wrapFilter = options.wrapSites ? new Set(options.wrapSites) : null;
  const markFilter = options.markSites ? new Set(options.markSites) : null;
  const wrappable = wrapFilter ? fullPlan.wrappable.filter((s) => wrapFilter.has(s)) : fullPlan.wrappable;
  const marks = markFilter ? fullPlan.marks.filter((s) => markFilter.has(s)) : fullPlan.marks;
  const needsImport = fullPlan.needsImport && wrappable.length > 0;
  const plan: WrapPlan = { ...fullPlan, wrappable, marks, needsImport };

  const { recodable } = splitCopies(fs, options.recodeSites ?? []);
  if (plan.wrappable.length === 0 && plan.marks.length === 0 && recodable.length === 0) return null;

  const caches: PackageCaches = { types: new Map(), runtimeModules: new Map() };
  const out = rewrite(fs, plan, recodable, options.mint, root, caches);
  try {
    verifyRewrite(fs, out, recodable, options.index, options.foreignIndex);
  } catch {
    return null;
  }
  return { text: out.text, edits: out.sourceEdits, assigned: out.assigned, recoded: out.recoded };
}

// ---------------------------------------------------------------- generate

/** Read and verify a project's registry before writing any files (parseability, boundary, namespace). */
export function validateGenerateRegistry(loaded: LoadedConfig): { regPath: string; read: ReadRegistry } {
  const { namespace } = loaded.config;
  const regPath = registryPath(loaded.root, loaded.config.registry);
  const read = readRegistry(regPath);
  if (read.registry && read.registry.namespace !== namespace) {
    throw new RegistryError(
      `Registry namespace ${read.registry.namespace} does not match config namespace ${namespace}`,
      [`Restore the intended namespace in ${loaded.config.registry} or callsign.config.json, then run generate`],
    );
  }
  return { regPath, read };
}

export async function generate(loaded: LoadedConfig, options: GenerateOptions = {}): Promise<GenerateResult> {
  return generateFromScan(loaded, options);
}

/** Internal to doctor and workspace pre-flight. A snapshot is valid for one run, never across writes. */
export async function generateFromScan(
  loaded: LoadedConfig,
  options: GenerateOptions,
  snapshot?: ScanResult,
  validated?: { regPath: string; read: ReadRegistry },
): Promise<GenerateResult> {
  const dryRun = options.dryRun ?? false;
  let scope: GenerateScope = { mode: "full" };
  let inScope: ((file: string) => boolean) | null = null;
  if (options.staged) {
    const staged = options.stagedResult ?? stagedFiles(loaded.root);
    if (!staged.ok) {
      throw new ConfigError(`Cannot resolve --staged files: ${staged.reason}`);
    }
    scope = { mode: "staged", stagedFiles: staged.files };
    const stagedSet = new Set(staged.files);
    inScope = (file) => stagedSet.has(file);
  } else if (options.resolvedPaths !== undefined || options.paths !== undefined) {
    const targets = options.resolvedPaths ?? resolveTargetPaths(loaded.root, options.paths!);
    scope = { mode: "paths", paths: targets.map((t) => (t === "" ? "." : t)) };
    inScope = (file) => matchesTargetPaths(file, targets);
  }

  const { namespace } = loaded.config;
  const { regPath, read: { registry: previous, conflicted } } = validated ?? validateGenerateRegistry(loaded);
  const scan = snapshot ?? await scanProject(loaded);

  const result: GenerateResult = {
    dryRun,
    scope,
    provisional: dryRun,
    provisionalNotice: dryRun ? PROVISIONAL_NOTICE : null,
    assigned: [],
    restored: [],
    preserved: 0,
    filesChanged: [],
    skipped: [],
    ambiguous: inScope ? scan.ambiguous.filter((a) => inScope(a.file)) : scan.ambiguous,
    throwSummary: summarizeThrows(scan.throws),
    duplicates: [],
    recoded: [],
    invalid: [],
    reused: [],
    recodedReused: [],
    registry: { path: loaded.config.registry, changed: false, changes: [], resolvedConflict: conflicted },
    problems: scan.problems,
  };

  // Refuse to modify anything if any file failed to parse: a partial scan could
  // retire identifiers that still exist in the unparseable file.
  if (scan.problems.length > 0) return result;

  const { identified, valid, invalid } = splitSites(scan, namespace);
  result.preserved = identified.length;
  result.invalid = (inScope ? invalid.filter((s) => inScope(s.file)) : invalid).map(viewSite);

  // Duplicates: decide which location is the original from the registry. With
  // --fix-duplicates, copies of a clearly identified original get new codes;
  // anything ambiguous is only reported.
  const resolutions = findDuplicates(valid).map((d) => resolveDuplicate(d, previous?.errors[d.code]));
  // Retired codes on a different error: never reactivated. With --fix-reused they get new codes.
  const reuses = findReuses(valid, retiredHistory(previous)).map((r) => r.site);
  result.reused = (inScope ? reuses.filter((s) => inScope(s.file)) : reuses).map(viewSite);
  const reusedSet = new Set<ErrorSite>(options.fixReused ? reuses : []);
  const copiesByFile = groupBy(
    [...new Set<ErrorSite>([...(options.fixDuplicates ? resolutions.flatMap((r) => r.copies) : []), ...reusedSet])],
    (site) => site.file,
  );

  const caches: PackageCaches = { types: new Map(), runtimeModules: new Map() };
  const taken = new Set<string>([...Object.keys(previous?.errors ?? {}), ...identified.map((s) => s.code!)]);
  const idSource = options.idSource ?? randomHex;
  const mint = () => mintCode(namespace, taken, idSource);
  // An error whose code was dropped by an edit gets that code back instead of a new one.
  const restorable = restorableCodes(previous, scan.files);
  const restoredCodes = new Set(restorable.values());
  const mintFor = (site: ErrorSite) => restorable.get(site) ?? mint();
  const newSites: ErrorSite[] = [];
  /** Copies that were given a new code; their old (duplicated) site is dropped from `valid`. */
  const recodedOld = new Set<ErrorSite>();
  /** Copies that could not be rewritten; their duplicate stays unresolved. */
  const failedCopies = new Map<ErrorSite, string>();

  for (const fs of scan.files) {
    if (inScope && !inScope(fs.file)) continue;
    const plan = planWraps(fs);
    result.skipped.push(...plan.skipped);
    const { recodable, failed } = splitCopies(fs, copiesByFile.get(fs.file) ?? []);
    for (const [site, reason] of failed) failedCopies.set(site, reason);
    if (plan.wrappable.length === 0 && plan.marks.length === 0 && recodable.length === 0) continue;

    const out = rewrite(fs, plan, recodable, mintFor, loaded.root, caches);
    for (const n of out.notes) result.skipped.push({ file: n.site.file, line: n.site.line, reason: `Shown code not updated, check the message by hand: ${n.reason}` });
    const undo = (reason: string) => {
      for (const s of [...plan.wrappable, ...plan.marks]) result.skipped.push({ file: s.file, line: s.line, reason });
      for (const s of recodable) failedCopies.set(s, reason);
      for (const s of out.assigned) if (!restoredCodes.has(s.code!)) taken.delete(s.code!);
      for (const r of out.recoded) taken.delete(r.to.code!);
    };
    try {
      verifyRewrite(fs, out, recodable, scan.index, scan.foreignIndex);
    } catch (err) {
      undo(`Unsafe transformation: ${(err as Error).message}`);
      continue;
    }
    const target = join(loaded.root, fs.file);
    if (isSymlink(target) || !isInsideRoot(loaded.root, target)) {
      undo("File is a symlink or resolves outside the project root");
      continue;
    }

    if (!dryRun) atomicWrite(target, out.text);
    result.filesChanged.push(fs.file);
    newSites.push(...out.assigned, ...out.recoded.map((r) => r.to));
    for (const s of out.assigned) {
      if (restoredCodes.has(s.code!)) result.restored.push(viewSite(s));
      else result.assigned.push({ ...viewSite(s), provisional: dryRun });
    }
    for (const r of out.recoded) {
      recodedOld.add(r.from);
      const entry = { from: r.from.code!, ...viewSite(r.to), provisional: dryRun };
      if (reusedSet.has(r.from)) result.recodedReused.push(entry);
      else result.recoded.push(entry);
    }
  }

  const allDuplicates = unfixedDuplicates(resolutions, recodedOld, failedCopies, options.fixDuplicates ?? false);
  result.duplicates = inScope ? allDuplicates.filter((d) => d.sites.some((s) => inScope(s.file))) : allDuplicates;

  const siteKey = (s: { file: string; line: number; column: number }) => `${s.file}:${s.line}:${s.column}`;
  const recodedReusedSites = new Set(result.recodedReused.map(siteKey));
  result.reused = result.reused.filter((r) => !recodedReusedSites.has(siteKey(r)));
  // A reused site that --fix-reused could not rewrite says why.
  if (failedCopies.size > 0 && reusedSet.size > 0) {
    const reusedByKey = new Map(result.reused.map((r) => [siteKey(r), r]));
    for (const [site, reason] of failedCopies) {
      if (!reusedSet.has(site)) continue;
      const view = reusedByKey.get(siteKey(site));
      if (view) view.reason = reason;
    }
  }
  const { registry, changes } = reconcile(namespace, [...valid.filter((s) => !recodedOld.has(s)), ...newSites], previous);
  // Scoped generate must never retire registry codes belonging to untouched files outside the target scope.
  let finalChanges = changes;
  if (inScope && previous) {
    const preservedRetired = new Set<string>();
    for (const c of changes) {
      if (c.change !== "retired") continue;
      const prevEntry = previous.errors[c.code];
      if (prevEntry && prevEntry.status === "active" && !inScope(prevEntry.file)) {
        registry.errors[c.code] = { ...prevEntry };
        preservedRetired.add(c.code);
      }
    }
    if (preservedRetired.size > 0) {
      finalChanges = changes.filter((c) => !(c.change === "retired" && preservedRetired.has(c.code)));
    }
  }
  result.registry.changes = finalChanges;
  const nextRegistry = serializeRegistry(registry);
  const current = existsSync(regPath) ? readFileSync(regPath, "utf8") : null;
  result.registry.changed = current !== nextRegistry;
  if (!dryRun && result.registry.changed) {
    mkdirSync(dirname(regPath), { recursive: true });
    atomicWrite(regPath, nextRegistry);
  }
  return result;
}

/** Every duplicate that is not fully fixed, with Callsign's reading of it. */
function unfixedDuplicates(
  resolutions: DuplicateResolution[],
  recodedOld: Set<ErrorSite>,
  failedCopies: Map<ErrorSite, string>,
  fixDuplicates: boolean,
): GenerateResult["duplicates"] {
  const out: GenerateResult["duplicates"] = [];
  for (const r of resolutions) {
    // A retired code carried by several errors stops being a duplicate once --fix-reused has given
    // all but one of them a new code.
    if (r.sites.filter((s) => !recodedOld.has(s)).length <= 1) continue;
    const unfixed = r.copies.filter((s) => !recodedOld.has(s));
    if (fixDuplicates && r.original && unfixed.length === 0) continue;
    const failures = unfixed.map((s) => failedCopies.get(s)).filter((x): x is string => x !== undefined);
    out.push({
      code: r.code,
      sites: r.sites.map(viewSite),
      original: r.original ? viewSite(r.original) : null,
      copies: r.copies.map(viewSite),
      fixable: r.original !== null && failures.length === 0,
      reason: failures.length ? `${r.reason}. Could not rewrite a copy: ${failures[0]}` : r.reason,
    });
  }
  return out;
}
