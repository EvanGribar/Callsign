import type { SkipKind, ThrowAccount } from "./throws.js";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, posix, relative, resolve } from "node:path";
import { parse, type ParserPlugin } from "@babel/parser";
import ignore, { type Ignore } from "ignore";
import { globSync } from "tinyglobby";
import { insideRootChecker } from "./boundary.js";
import { CONFIG_FILE, ConfigError, loadConfig, RUNTIME_MODULE, type LoadedConfig } from "./config.js";
import { forEachChild, messagePattern, staticString, unwrapTs, type Node } from "./ast.js";
import { collectBindings, isRuntimeSource, ScopeIndex } from "./scope.js";
import { aliasResolver } from "./aliases.js";
import {
  calleeRef,
  CALLABLE_CONSTRUCTORS,
  collectFacts,
  ErrorIndex,
  isObjectAssign,
  messageArgument,
  SUPPORTED_CONSTRUCTORS,
  type FileFacts,
  type Ref,
  type Resolution,
  type WorkspaceHook,
} from "./errors.js";
import { packageErrors } from "./packages.js";
import { ancestorsAt, collectMarks, markToSite } from "./failure-marks.js";
import {
  createFailureCollector,
  isFailureFile,
  scanFailureAst,
  type FailureCollector,
  type FailureReport,
  type RawComment,
} from "./failures.js";
import { toPosix } from "./util.js";
import { subpathImportResolver, withWorkspaceCache, workspaceModules } from "./workspaces.js";
import { languageOf } from "./languages/catalog.js";
import {
  buildForeignIndex,
  collectForeignFacts,
  scanForeign,
  type ForeignFacts,
  type ForeignIndex,
} from "./languages/foreign.js";
import type { Lexed } from "./languages/lexer.js";
import type { Instrument } from "./languages/native/common.js";

export { SUPPORTED_CONSTRUCTORS };

export interface ErrorSite {
  /** Project-relative path with forward slashes. */
  file: string;
  /** 1-based line and column of the error expression. */
  line: number;
  column: number;
  /** Constructor name (e.g. "Error"), or null when identify() wraps a non-constructor expression. */
  kind: string | null;
  /** Enclosing function/method name when determinable. */
  symbol: string | null;
  /** Static message text when the first argument is a plain string. */
  message: string | null;
  /**
   * For a template literal message with substitutions (`Order ${id} not found`): its fixed text with
   * each substitution shown as `${…}`. Informational only: never stored in the registry. `message` stays null.
   */
  messagePattern: string | null;
  /** Identifier embedded in source, or null if the site is not yet identified. */
  code: string | null;
  /**
   * `failure-site` for an explicit `// callsign:failure` mark (see failure-marks.ts); absent for errors, so
   * every existing output is unchanged. For a mark, `start`/`end` cover the comment and `codeStart`/`codeEnd`
   * the bare identifier inside it, not a string literal.
   */
  type?: "failure-site";
  /** Byte offsets of the error expression, e.g. `new X(...)` (for instrumentation). */
  start: number;
  end: number;
  /** For unidentified sites: whether the file's identify binding is visible (not shadowed) here. */
  identifyUsable: boolean;
  /** For identified sites: byte offsets of the code string literal (quotes included). */
  codeStart: number | null;
  codeEnd: number | null;
  /**
   * Languages other than JavaScript: the expression to wrap when it is not the source text as
   * written (Python `raise ValueError` is wrapped as `ValueError()`). Never shown or stored.
   */
  wrapText?: string;
}

/**
 * A location that looks like it raises an error, but where Callsign cannot
 * prove that the expression creates a new error object. Reported, never
 * transformed.
 */
export interface AmbiguousSite {
  file: string;
  line: number;
  column: number;
  symbol: string | null;
  /** Source text of the expression (truncated). */
  expression: string;
  reason: string;
}

export interface FileScan {
  file: string;
  source: string;
  sites: ErrorSite[];
  ambiguous: AmbiguousSite[];
  /** Every `throw` statement in the file and what became of it. */
  throws: ThrowAccount[];
  /** Local name bound to identify() from the runtime package, if imported. */
  identifyLocal: string | null;
  /** Whether a name is neither declared nor referenced anywhere in this file. */
  isNameFree: (name: string) => boolean;
  /** Info needed to insert an import. */
  importInsertAt: number;
  importInsertPrefix: string;
  importInsertSuffix: string;
  moduleKind: "esm" | "cjs" | "unknown";
  /** The file's language id from the catalog; absent for JavaScript and TypeScript. */
  language?: string;
  /**
   * Languages other than JavaScript: how `generate` wraps an error and imports the runtime, or
   * null when the language has annotations only.
   */
  instrument?: Instrument | null;
  /** Start offsets of fresh error branches requested by callers (including other files). */
  freshBranches?: number[];
}

export interface ScanProblem {
  file: string;
  message: string;
}

export interface ScanOptions {
  /** Retain each file's full source string on `FileScan.source` (default: `true`). Pass `false` for read-only scans. */
  includeSource?: boolean;
  /** Also analyze shipped JavaScript/TypeScript ASTs for failure candidates in the same pass. */
  failures?: boolean;
}

export interface ScanResult {
  files: FileScan[];
  problems: ScanProblem[];
  sites: ErrorSite[];
  ambiguous: AmbiguousSite[];
  /** Every `throw` statement scanned, so nothing is dropped silently. */
  throws: ThrowAccount[];
  /** Error classes and factories known across the scanned files. */
  index: ErrorIndex;
  /** Exception classes known across the scanned files in other languages. */
  foreignIndex: ForeignIndex;
  /** Populated when `scanProject(loaded, { failures: true })` is called. */
  failures?: FailureReport;
}

export async function discoverFiles(loaded: LoadedConfig): Promise<string[]> {
  return discoverProjectFilesSync(loaded).files;
}

/**
 * Directories below the root that have their own callsign.config.json: separate
 * projects (e.g. workspace packages), whose files this project leaves alone.
 */
function nestedProjects(loaded: LoadedConfig): string[] {
  return globSync([`**/${CONFIG_FILE}`], {
    cwd: loaded.root,
    ignore: ["**/.git/**", "**/node_modules/**"],
    onlyFiles: true,
    dot: false,
    expandDirectories: false,
    followSymbolicLinks: false,
  })
    .map(toPosix)
    .filter((f) => f !== CONFIG_FILE)
    .map((f) => f.slice(0, -CONFIG_FILE.length - 1))
    .sort();
}

interface DiscoveryResult {
  files: string[];
  nested: string[];
}

function discoverProjectFilesSync(loaded: LoadedConfig): DiscoveryResult {
  const patterns = [...loaded.config.include, `**/${CONFIG_FILE}`];
  if (loaded.config.gitignore) patterns.push("**/.gitignore");
  const raw = globSync(patterns, {
    cwd: loaded.root,
    ignore: ["**/.git/**", ...loaded.exclude],
    onlyFiles: true,
    dot: false,
    expandDirectories: false,
    followSymbolicLinks: false,
  });

  const configSuffix = `/${CONFIG_FILE}`;
  const nestedDirs: string[] = [];
  const ignoreFiles: string[] = [];
  const candidates: string[] = [];
  for (const entry of raw) {
    const f = toPosix(entry);
    if (f === CONFIG_FILE) continue;
    if (f.endsWith(configSuffix)) {
      nestedDirs.push(f.slice(0, -configSuffix.length));
    } else if (loaded.config.gitignore && (f === ".gitignore" || f.endsWith("/.gitignore"))) {
      ignoreFiles.push(f);
    } else {
      candidates.push(f);
    }
  }
  nestedDirs.sort();
  const nestedPrefixes = nestedDirs.map((d) => `${d}/`);

  // Never read or rewrite anything outside the project, or reached through a symlink
  // (a symlink can point outside the root, or alias a file that is already scanned).
  const insideRoot = insideRootChecker(loaded.root, { rejectSymlinks: true });
  const normalized = candidates.filter((f) => {
    const abs = join(loaded.root, f);
    return insideRoot(abs) && !nestedPrefixes.some((d) => f.startsWith(d));
  });
  const projectIgnoreFiles = nestedPrefixes.length
    ? ignoreFiles.filter((f) => !nestedPrefixes.some((d) => f.startsWith(d)))
    : ignoreFiles;
  const filtered = loaded.config.gitignore
    ? applyGitignore(loaded, normalized, projectIgnoreFiles, insideRoot)
    : normalized;
  return { files: filtered.sort(), nested: nestedDirs };
}

interface IgnoreScope {
  /** Directory of the ignore file, relative to root, with trailing slash ("" for root). */
  dir: string;
  matcher: Ignore;
  /** Path from the ignore file's directory to the project root, with trailing slash ("" when it is inside the project). */
  base?: string;
}

/** The nearest directory at or above `root` that holds a `.git`, or null outside a repository. */
function findRepoRoot(root: string): string | null {
  for (let current = resolve(root); ; ) {
    if (existsSync(join(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Filter out files matched by .gitignore files (root and nested) and
 * .git/info/exclude, following git's rules: patterns are relative to the
 * directory of the file that declares them, deeper files take precedence, and
 * negations (`!pattern`) re-include files.
 */
function applyGitignore(
  loaded: LoadedConfig,
  files: string[],
  ignoreFiles: string[],
  insideRoot: (target: string) => boolean,
): string[] {
  const scopes: IgnoreScope[] = [];
  // When the project sits inside a larger repository (a package of a monorepo), git also applies the
  // ignore files of every directory above it, up to the repository root, and the repository's exclude file.
  const rootAbs = resolve(loaded.root);
  const repoRoot = findRepoRoot(rootAbs);
  const above: string[] = [];
  if (repoRoot) {
    for (let d = dirname(rootAbs); !relative(repoRoot, d).startsWith(".."); d = dirname(d)) {
      above.unshift(d);
      if (d === repoRoot) break;
    }
  }
  const addIgnoreFile = (path: string, scope: Omit<IgnoreScope, "matcher">) => {
    try {
      if (existsSync(path)) scopes.push({ ...scope, matcher: ignore().add(readFileSync(path, "utf8")) });
    } catch {
      // Unreadable ignore file: fall back to not ignoring by it.
    }
  };
  const baseFrom = (d: string) => `${toPosix(relative(d, rootAbs))}/`;
  if (repoRoot && repoRoot !== rootAbs)
    addIgnoreFile(join(repoRoot, ".git/info/exclude"), { dir: "", base: baseFrom(repoRoot) });
  else if (insideRoot(join(loaded.root, ".git/info/exclude")))
    addIgnoreFile(join(loaded.root, ".git/info/exclude"), { dir: "" });
  for (const d of above) addIgnoreFile(join(d, ".gitignore"), { dir: "", base: baseFrom(d) });
  for (const f of ignoreFiles) {
    const dir = f.slice(0, f.length - ".gitignore".length);
    const path = join(loaded.root, f);
    if (!insideRoot(path)) continue;
    addIgnoreFile(path, { dir });
  }
  scopes.sort((a, b) => a.dir.split("/").length - b.dir.split("/").length || a.dir.localeCompare(b.dir));
  if (scopes.length === 0) return files;

  return files.filter((file) => {
    let ignored = false;
    for (const scope of scopes) {
      if (!file.startsWith(scope.dir)) continue;
      const result = scope.matcher.test((scope.base ?? "") + file.slice(scope.dir.length));
      if (result.ignored) ignored = true;
      else if (result.unignored) ignored = false;
    }
    return !ignored;
  });
}

export async function scanProject(loaded: LoadedConfig, options: ScanOptions = {}): Promise<ScanResult> {
  return withWorkspaceCache(async () => {
    const includeSource = options.includeSource ?? true;
    const { files: fileNames, nested } = discoverProjectFilesSync(loaded);
    const reads = await readSources(loaded.root, fileNames);
    const failureCollector = options.failures ? createFailureCollector() : undefined;
    const { extracted, foreign, problems, index } = indexProjectFrom(
      loaded,
      fileNames,
      reads,
      new Map(),
      { extract: true, includeSource, failureCollector },
      nested,
    );
    const foreignIndex = buildForeignIndex(
      foreign.map((f) => f.facts),
      loaded.config.errorClasses,
    );
    const branches = new Map<string, Set<number>>();
    const jsFiles = extracted.map((ext) => resolveFile(ext, index, branches));
    // An importing file may be visited after its helper. Resolve those references once.
    for (let i = 0; i < jsFiles.length; i++) {
      const f = jsFiles[i]!;
      const starts = branches.get(f.file);
      if (starts?.size) {
        f.freshBranches = [...starts];
        addFreshBranches(f, extracted[i]!, index, starts);
      }
    }
    const foreignFiles = foreign.map((f) => {
      const lx = f.lx;
      f.lx = undefined;
      const scan = scanForeign(f.file, f.source, languageOf(f.file)!, foreignIndex, lx);
      if (!includeSource) scan.source = "";
      return scan;
    });
    const files = [...jsFiles, ...foreignFiles].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
    return {
      files,
      problems,
      sites: files.flatMap((f) => f.sites),
      ambiguous: files.flatMap((f) => f.ambiguous),
      throws: files.flatMap((f) => f.throws),
      index,
      foreignIndex,
      ...(failureCollector ? { failures: failureCollector.finalize() } : {}),
    };
  });
}

/** Workspace package root -> its index (null while it is being built, to stop import cycles). */
type IndexCache = Map<string, ErrorIndex | null>;

/** The result of reading one source file: its text, or why it could not be read. */
type SourceRead = { source: string; error?: undefined } | { source?: undefined; error: string };

/**
 * Read all files with bounded concurrency, preserving their order. Each entry carries its own
 * result (including a read error), so problems are still reported in file order.
 */
async function readSources(root: string, fileNames: string[]): Promise<SourceRead[]> {
  const reads = new Array<SourceRead>(fileNames.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= fileNames.length) return;
      try {
        reads[i] = { source: await readFile(join(root, fileNames[i]!), "utf8") };
      } catch (err) {
        reads[i] = { error: (err as Error).message };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(16, fileNames.length) }, worker));
  return reads;
}

function readSourcesSync(root: string, fileNames: string[]): SourceRead[] {
  return fileNames.map((file) => {
    try {
      return { source: readFileSync(join(root, file), "utf8") };
    } catch (err) {
      return { error: (err as Error).message };
    }
  });
}

/** Parse a project's files and build its error index. */
function indexProject(
  loaded: LoadedConfig,
  cache: IndexCache,
): { extracted: ExtractedFile[]; foreign: ForeignFile[]; problems: ScanProblem[]; index: ErrorIndex } {
  const { files: fileNames, nested } = discoverProjectFilesSync(loaded);
  return indexProjectFrom(
    loaded,
    fileNames,
    readSourcesSync(loaded.root, fileNames),
    cache,
    { extract: false, includeSource: false },
    nested,
  );
}

function indexProjectFrom(
  loaded: LoadedConfig,
  fileNames: string[],
  reads: SourceRead[],
  cache: IndexCache,
  options: { extract: boolean; includeSource: boolean; failureCollector?: FailureCollector },
  nested?: string[],
): { extracted: ExtractedFile[]; foreign: ForeignFile[]; problems: ScanProblem[]; index: ErrorIndex } {
  const extracted: ExtractedFile[] = [];
  const factsByFile = new Map<string, FileFacts>();
  const foreign: ForeignFile[] = [];
  const problems: ScanProblem[] = [];
  let cachedLexed = 0;
  for (let i = 0; i < fileNames.length; i++) {
    const file = fileNames[i]!;
    const read = reads[i]!;
    const trackFailure = options.failureCollector !== undefined && isFailureFile(file);
    // Release the source slot as soon as it is consumed so read-only scans can GC raw source text during Pass 1.
    reads[i] = undefined as unknown as SourceRead;
    if (read.error !== undefined) {
      const message = `Unreadable file: ${read.error}`;
      problems.push({ file, message });
      if (trackFailure) options.failureCollector!.recordProblem(file, message);
      continue;
    }
    const source = read.source;
    const lang = languageOf(file);
    if (lang) {
      // Any other language: read by the lexer, which never fails.
      const { facts, lx } = collectForeignFacts(source, lang);
      const entry: ForeignFile = { file, source, facts };
      if (options.extract && lx && cachedLexed < MAX_CACHED_LEXED) {
        entry.lx = lx;
        cachedLexed++;
      }
      foreign.push(entry);
      continue;
    }
    try {
      if (options.extract) {
        const res = parseAndExtract(
          file,
          source,
          options.includeSource,
          trackFailure ? options.failureCollector : undefined,
        );
        factsByFile.set(file, res.facts);
        extracted.push(res.extracted);
      } else {
        factsByFile.set(file, parseFactsOnly(file, source));
      }
    } catch (err) {
      const message = `Parse error: ${(err as Error).message}`;
      problems.push({ file, message });
      if (trackFailure) options.failureCollector!.recordProblem(file, message);
    }
  }
  const index = new ErrorIndex(factsByFile, {
    aliases: aliasResolver(loaded.root, loaded.config.tsconfig),
    subpathImports: subpathImportResolver(loaded.root),
    packages: packageErrors(loaded.config.packageErrors),
    workspace: workspaceHook(loaded, cache, nested),
  });
  return { extracted, foreign, problems, index };
}

/** Cap retained Pass 1 Lexed objects between passes so huge foreign repos stay memory-bounded. */
const MAX_CACHED_LEXED = 512;

/** A file in a language other than JavaScript, read but not yet classified. */
interface ForeignFile {
  file: string;
  source: string;
  facts: ForeignFacts;
  lx?: Lexed;
}

/**
 * Follow imports of other workspace packages by name. A package inside this
 * project resolves to its scanned files; one outside it is indexed on demand
 * (read only, with its own config when it has one) and asked about the export.
 */
function workspaceHook(loaded: LoadedConfig, cache: IndexCache, nested?: string[]): WorkspaceHook | null {
  const modules = workspaceModules(loaded.root, nested ? () => nested : () => nestedProjects(loaded));
  if (!modules) return null;
  return {
    paths(source) {
      const pkg = modules.find(source);
      if (!pkg || pkg.inProject === null) return null;
      return pkg.candidates.map((c) => (pkg.inProject === "." ? c : `${pkg.inProject}/${c}`));
    },
    resolve(module, path, want): Resolution | undefined {
      const pkg = modules.find(module);
      if (!pkg || pkg.inProject !== null || want === "class-factory") return undefined;
      const where = `"${module}" (${toPosix(relative(modules.workspace.root, pkg.root))})`;
      if (!cache.has(pkg.root)) {
        cache.set(pkg.root, null);
        try {
          cache.set(pkg.root, indexProject(loadConfig(pkg.root), cache).index);
        } catch (err) {
          if (!(err instanceof ConfigError)) throw err;
          return { ok: false, reason: `${where} has an invalid ${CONFIG_FILE}` };
        }
      }
      const index = cache.get(pkg.root);
      if (!index)
        return { ok: false, reason: `${where} is part of a cycle of workspace packages importing each other` };
      const entry = pkg.candidates.map((c) => index.findFile(c)).find((f) => f !== null);
      if (!entry) return { ok: false, reason: `Callsign could not find the source file of ${where}` };
      const [first, ...rest] = path.split(".");
      let ref: Ref = { t: "import", file: entry, source: `./${posix.basename(entry)}`, imported: first! };
      for (const prop of rest) ref = { t: "member", base: ref, prop };
      const res = want === "class" ? index.constructs(ref) : index.creates(ref);
      return res.ok || ("identified" in res && res.identified)
        ? res
        : { ok: false, reason: `in ${where}, ${"reason" in res ? res.reason : ""}` };
    },
  };
}

const BASE_PLUGINS: ParserPlugin[] = ["decorators", "decoratorAutoAccessors", "deferredImportEvaluation"];

function pluginsFor(file: string): ParserPlugin[] {
  // Decorators (NestJS, TypeORM, Angular, MobX), auto-accessors (TS 4.9+), and deferred imports (TS 5.9+)
  // are standard enough to always enable.
  if (/\.(ts|mts|cts)$/.test(file)) return ["typescript", ...BASE_PLUGINS];
  if (/\.tsx$/.test(file)) return ["typescript", "jsx", ...BASE_PLUGINS];
  return ["jsx", ...BASE_PLUGINS];
}

/**
 * Errors Babel reports that leave a complete, correct syntax tree, so the file can
 * still be analyzed: TypeScript parameter decorators (`constructor(@Inject() x)`,
 * which only the legacy decorators proposal defines), decorated `declare` fields
 * and decorated abstract methods (`DecoratorAbstractMethod`), and a name declared
 * twice, which Babel flags for valid TypeScript such as a `declare global { var x }`
 * beside `export const x` (scope analysis already treats such names as unknown).
 */
const RECOVERABLE = new Set(["UnsupportedParameterDecorator", "VarRedeclaration", "DecoratorAbstractMethod"]);

function keyName(key: Node | undefined): string | null {
  if (!key) return null;
  if (key.type === "Identifier" || key.type === "PrivateName") {
    return key.type === "PrivateName" ? `#${key.id?.name ?? key.name}` : key.name;
  }
  return staticString(key);
}

/** Best-effort name of the function/method enclosing the node. */
export function enclosingSymbol(ancestors: Node[]): string | null {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const node = ancestors[i]!;
    const parent = ancestors[i - 1];
    switch (node.type) {
      case "FunctionDeclaration":
        if (node.id) return node.id.name;
        if (parent?.type === "ExportDefaultDeclaration") return "default";
        break;
      case "ClassMethod":
      case "ClassPrivateMethod":
      case "ObjectMethod": {
        const method = keyName(node.key);
        const cls = ancestors[i - 2];
        const clsName =
          (cls?.type === "ClassDeclaration" || cls?.type === "ClassExpression") && cls.id ? cls.id.name : null;
        if (method) return clsName ? `${clsName}.${method}` : method;
        break;
      }
      case "ArrowFunctionExpression":
      case "FunctionExpression": {
        const name = functionExpressionName(node, parent);
        if (name) return name;
        break;
      }
    }
  }
  return null;
}

/** The name a function expression is known by: its own, or the variable, property or export it is assigned to. */
function functionExpressionName(node: Node, parent: Node | undefined): string | null {
  if (node.id) return node.id.name;
  if (!parent) return null;
  if (parent.type === "VariableDeclarator" && parent.id?.type === "Identifier") return parent.id.name;
  if ((parent.type === "ObjectProperty" || parent.type === "ClassProperty") && parent.value === node)
    return keyName(parent.key);
  if (parent.type === "AssignmentExpression" && parent.left?.type === "MemberExpression")
    return keyName(parent.left.property);
  if (parent.type === "ExportDefaultDeclaration") return "default";
  return null;
}

interface ArgMessage {
  message: string | null;
  messagePattern: string | null;
}

interface ExprPos {
  start: number;
  end: number;
  line: number;
  column: number;
  expression: string;
  identifyUsable: boolean;
  ignored: boolean;
  tracked: boolean;
}

/** Compact, AST-free representation of a candidate expression extracted in Pass 1. */
type ExprCandidate =
  | (ExprPos & {
      kind: "new";
      /** Non-null for `new (c ? A : B)(...)` / `new (a ?? B)(...)`; null for normal `new X(...)`. */
      branchRefs: (Ref | null)[] | null;
      ref: Ref | null;
      arg0: ArgMessage;
      arg1: ArgMessage;
    })
  | (ExprPos & {
      kind: "call";
      ref: Ref | null;
      builtinMsg: ArgMessage | null;
      firstArgIsIdentifier: boolean;
      callArgs: (ExprCandidate | null)[];
    })
  | (ExprPos & {
      kind: "object-assign";
      inner: ExprCandidate | null;
    })
  | {
      kind: "identify";
      start: number;
      end: number;
      line: number;
    }
  | {
      kind: "conditional";
      start: number;
      end: number;
      line: number;
      consequent: ExprCandidate | null;
      alternate: ExprCandidate | null;
    }
  | {
      kind: "identifier";
      start: number;
      end: number;
      line: number;
      ignored: boolean;
      tracked: boolean;
      /** Declaration start if this identifier resolves to a `const` in `constInits`, else null. */
      declStart: number | null;
      /** True when the resolved `const` is declared in the same enclosing function and is immutable. */
      isLocalConst: boolean;
    }
  | {
      kind: "other";
      start: number;
      end: number;
      line: number;
    };

interface ValueCandidate {
  expr: ExprCandidate;
  symbol: string | null;
}

interface IdentifiedCandidate {
  line: number;
  column: number;
  symbol: string | null;
  code: string;
  start: number;
  end: number;
  codeStart: number | null;
  codeEnd: number | null;
  inner: ExprCandidate | null;
}

interface ThrowCandidate {
  line: number;
  column: number;
  symbol: string | null;
  expression: string;
  arg: ExprCandidate | null;
  ignored: boolean;
  fallbackSkip: { skipKind: SkipKind; reason: string };
}

interface ConstInitCandidate {
  expr: ExprCandidate | null;
  symbol: string | null;
  /** True when the initializer is a ConditionalExpression, NewExpression, CallExpression, or Identifier. */
  followInHeld: boolean;
}

/** AST-free per-file summary extracted in Pass 1 and resolved against `ErrorIndex` in Pass 2. */
interface ExtractedFile {
  file: string;
  source: string;
  identifyLocal: string | null;
  namesUsed: Set<string>;
  importInsertAt: number;
  importInsertPrefix: string;
  importInsertSuffix: string;
  moduleKind: FileScan["moduleKind"];
  ignoreLines: Set<number>;
  identified: IdentifiedCandidate[];
  values: ValueCandidate[];
  throws: ThrowCandidate[];
  constCandidates: Map<number, ConstInitCandidate> | null;
  freshBranches: Map<number, ValueCandidate> | null;
  markSites: ErrorSite[];
}

const FUNCTIONS = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
]);

/** Comment text that skips the next error location: `// callsign-ignore` (optionally followed by a reason). */
const IGNORE_COMMENT = /^\s*\*?\s*callsign-ignore\b/;

/** Comment text that opts an ambiguous error location into `generate`: `// callsign-track` (optionally followed by a reason). */
const TRACK_COMMENT = /^\s*\*?\s*callsign-track\b/;

export type ParsedComment = Node & {
  value: string;
  loc: { start: { line: number; column: number }; end: { line: number; column: number } };
};

export interface ParsedAst {
  program: Node;
  comments: ParsedComment[];
}

export function parseAst(file: string, source: string): ParsedAst {
  const ast = parse(source, {
    sourceType: "unambiguous",
    plugins: pluginsFor(file),
    allowReturnOutsideFunction: true,
    errorRecovery: true,
  }) as unknown as { program: Node; errors?: { reasonCode?: string }[]; comments?: ParsedComment[] };
  const fatal = (ast.errors ?? []).find((e) => !RECOVERABLE.has(e.reasonCode ?? ""));
  if (fatal) throw fatal;
  return { program: ast.program, comments: ast.comments ?? [] };
}

function makeIsRuntimeIdentify(scope: ScopeIndex): (callee: Node | undefined) => boolean {
  return (callee: Node | undefined) => {
    if (callee?.type === "Identifier") return scope.resolve(callee.name, callee.start)?.runtimeIdentify === true;
    // `rt.identify(...)` where `rt` is `import * as rt from "@callsign/runtime"` or `const rt = require("@callsign/runtime")`.
    if (callee?.type !== "MemberExpression" || callee.computed || callee.object?.type !== "Identifier") return false;
    if (callee.property?.type !== "Identifier" || callee.property.name !== "identify") return false;
    const from = scope.resolve(callee.object.name, callee.object.start)?.import;
    return (
      from !== undefined &&
      from.imported === "*" &&
      isRuntimeSource(from.source, RUNTIME_MODULE) &&
      !from.omit?.includes("identify")
    );
  };
}

/** Parse a file solely to collect cross-file facts (used for external workspace packages). */
function parseFactsOnly(file: string, source: string): FileFacts {
  const { program } = parseAst(file, source);
  const scope = new ScopeIndex(collectBindings(program, RUNTIME_MODULE));
  const isRuntimeIdentify = makeIsRuntimeIdentify(scope);
  return collectFacts(program, scope, file, isRuntimeIdentify, new Map());
}

function truncateExpr(source: string, start: number, end: number): string {
  const text = source.slice(start, end).replace(/\s+/g, " ");
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

function argMessage(arg: Node | undefined): ArgMessage {
  return { message: staticString(arg), messagePattern: messagePattern(arg) };
}

/**
 * `new (a ?? B)(...)`, `new (a || B)(...)`, `new (c ? A : B)(...)`: the constructors it may be,
 * or null when the callee is not a conditional or logical expression.
 */
function constructorBranches(callee: Node): Node[] | null {
  const c = unwrapTs(callee);
  if (c.type === "ConditionalExpression")
    return [c.consequent, c.alternate].flatMap((b: Node) => constructorBranches(b) ?? [unwrapTs(b)]);
  if (c.type === "LogicalExpression" && (c.operator === "??" || c.operator === "||")) {
    return [c.left, c.right].flatMap((b: Node) => constructorBranches(b) ?? [unwrapTs(b)]);
  }
  return null;
}

function throwFallbackSkip(e: Node | null): { skipKind: SkipKind; reason: string } {
  if (!e) return { skipKind: "other", reason: "nothing is thrown" };
  if (
    PRIMITIVE_NODES.has(e.type) ||
    (e.type === "Identifier" && e.name === "undefined") ||
    (e.type === "UnaryExpression" && e.operator !== "await")
  ) {
    return { skipKind: "primitive", reason: "a primitive value cannot carry a code; throw an Error instead" };
  }
  if (e.type === "Identifier")
    return {
      skipKind: "rethrow",
      reason: "rethrows an existing error (a caught error, a parameter, or a shared value)",
    };
  return {
    skipKind: "other",
    reason:
      "the thrown value is not a new error created here (a member read, await, or a call that returns an existing error)",
  };
}

/**
 * Parse a JS/TS file once, extract cross-file `FileFacts` and compact AST-free
 * candidate descriptors, and immediately drop the Babel AST, `ScopeIndex`, and `constInits`.
 */
function parseAndExtract(
  file: string,
  source: string,
  includeSource: boolean,
  failureCollector?: FailureCollector,
): { facts: FileFacts; extracted: ExtractedFile } {
  const { program, comments } = parseAst(file, source);
  if (failureCollector) {
    failureCollector.record(scanFailureAst(file, source, program, comments as unknown as RawComment[]));
  }
  const ignoreLines = new Set<number>();
  const trackLines = new Set<number>();
  for (const c of comments) {
    const endLine = (c.loc as unknown as { end: { line: number } }).end.line;
    if (IGNORE_COMMENT.test(c.value as string)) ignoreLines.add(endLine);
    if (TRACK_COMMENT.test(c.value as string)) trackLines.add(endLine);
  }
  const scope = new ScopeIndex(collectBindings(program, RUNTIME_MODULE));
  const constInits = new Map<number, Node>();
  const isRuntimeIdentify = makeIsRuntimeIdentify(scope);
  const identifyLocal = collectTopLevelIdentify(program, scope);
  const facts = collectFacts(program, scope, file, isRuntimeIdentify, constInits);
  const marks = collectMarks(comments, source);

  // Determine which NewExpression start offsets could ever be requested by `ErrorIndex.freshBranches()`.
  const potentialFreshStarts = new Set<number>();
  for (const [decl, factory] of facts.factories) {
    if (factory.fallsThrough || facts.mutable.has(decl)) continue;
    if (!factory.returns.some((p) => p.how === "param" || (p.how === "other" && p.localValue))) continue;
    for (const p of factory.returns) {
      if (p.how === "new") potentialFreshStarts.add(p.start);
    }
  }

  const isIgnoredLine = (line: number) => ignoreLines.has(line) || ignoreLines.has(line - 1);
  const isTrackedLine = (line: number) => trackLines.has(line) || trackLines.has(line - 1);
  const isIdentifyUsable = (start: number) =>
    identifyLocal === null || scope.resolve(identifyLocal, start)?.runtimeIdentify === true;

  const neededConsts = new Set<number>();

  const extractExpr = (raw: Node | undefined, enclosingFn: Node | undefined): ExprCandidate | null => {
    if (!raw || raw.type === "SpreadElement") return null;
    const e = unwrapTs(raw);
    const line = e.loc.start.line;
    if (e.type === "ConditionalExpression") {
      return {
        kind: "conditional",
        start: e.start,
        end: e.end,
        line,
        consequent: extractExpr(e.consequent, enclosingFn),
        alternate: extractExpr(e.alternate, enclosingFn),
      };
    }
    if (e.type === "Identifier") {
      const b = scope.resolve(e.name, e.start);
      const hasInit = b !== null && constInits.has(b.declStart);
      const isLocalConst = Boolean(
        hasInit &&
          enclosingFn &&
          b!.scopeStart >= enclosingFn.start &&
          b!.scopeEnd <= enclosingFn.end &&
          !scope.mutable.has(b!.declStart),
      );
      if (isLocalConst) neededConsts.add(b!.declStart);
      return {
        kind: "identifier",
        start: e.start,
        end: e.end,
        line,
        ignored: isIgnoredLine(line),
        tracked: isTrackedLine(line),
        declStart: hasInit ? b!.declStart : null,
        isLocalConst,
      };
    }
    if (e.type === "NewExpression") {
      const branches = constructorBranches(e.callee);
      let branchRefs: (Ref | null)[] | null = null;
      let ref: Ref | null = null;
      if (branches) {
        branchRefs = branches.map((b) => {
          const binding = b.type === "Identifier" ? scope.resolve(b.name, b.start) : null;
          const branch = binding?.immediateValue && !scope.mutable.has(binding.declStart) ? binding.immediateValue : b;
          return calleeRef(
            branch.type === "OptionalMemberExpression" ? { ...branch, type: "MemberExpression" } : branch,
            scope,
            file,
          );
        });
      } else {
        ref = calleeRef(e.callee, scope, file);
      }
      return {
        kind: "new",
        start: e.start,
        end: e.end,
        line,
        column: e.loc.start.column + 1,
        expression: truncateExpr(source, e.start, e.end),
        identifyUsable: isIdentifyUsable(e.start),
        ignored: isIgnoredLine(line),
        tracked: isTrackedLine(line),
        branchRefs,
        ref,
        arg0: argMessage(e.arguments[0] as Node | undefined),
        arg1: argMessage(e.arguments[1] as Node | undefined),
      };
    }
    if (e.type === "CallExpression") {
      if (isRuntimeIdentify(e.callee)) {
        return { kind: "identify", start: e.start, end: e.end, line };
      }
      if (isObjectAssign(e, scope)) {
        return {
          kind: "object-assign",
          start: e.start,
          end: e.end,
          line,
          column: e.loc.start.column + 1,
          expression: truncateExpr(source, e.start, e.end),
          identifyUsable: isIdentifyUsable(e.start),
          ignored: isIgnoredLine(line),
          tracked: isTrackedLine(line),
          inner: extractExpr(e.arguments[0] as Node | undefined, enclosingFn),
        };
      }
      const ref = calleeRef(e.callee, scope, file);
      const builtin = e.callee.type === "Identifier" && ref?.t === "global" && CALLABLE_CONSTRUCTORS.has(e.callee.name);
      const builtinMsg = builtin ? argMessage(e.arguments[messageArgument(e.callee.name)] as Node | undefined) : null;
      const args = e.arguments as Node[];
      const callArgs = args.map((a) => extractExpr(a, enclosingFn));
      return {
        kind: "call",
        start: e.start,
        end: e.end,
        line,
        column: e.loc.start.column + 1,
        expression: truncateExpr(source, e.start, e.end),
        identifyUsable: isIdentifyUsable(e.start),
        ignored: isIgnoredLine(line),
        tracked: isTrackedLine(line),
        ref,
        builtinMsg,
        firstArgIsIdentifier: args[0]?.type === "Identifier",
        callArgs,
      };
    }
    return { kind: "other", start: e.start, end: e.end, line };
  };

  // ES module signals: import/export declarations, import.meta, or top-level await
  // (Babel's "unambiguous" mode reports these as sourceType "module").
  let hasEsmSyntax = program.sourceType === "module";
  let hasRequire = false;
  // Positions of `reject` parameters of `new Promise((resolve, reject) => ...)` executors.
  const rejectParams = new Set<number>();
  const namesUsed = new Set<string>();
  const identified: IdentifiedCandidate[] = [];
  const values: ValueCandidate[] = [];
  const throws: ThrowCandidate[] = [];
  const declaratorAncestors = new Map<number, Node[]>();
  const freshBranches = potentialFreshStarts.size > 0 ? new Map<number, ValueCandidate>() : null;

  const findEnclosingFn = (path: Node[]): Node | undefined => {
    for (let i = path.length - 1; i >= 0; i--) {
      if (FUNCTIONS.has(path[i]!.type)) return path[i];
    }
    return undefined;
  };

  const ancestors: Node[] = [];
  const visitNode = (node: Node) => {
    switch (node.type) {
      case "Identifier":
        namesUsed.add(node.name);
        break;
      case "CallExpression":
        // Only the global CommonJS `require` counts; a local binding (e.g. from createRequire) does not.
        if (isGlobal(node.callee, "require", scope)) hasRequire = true;
        if (isRuntimeIdentify(node.callee)) {
          const [inner, codeArg] = node.arguments as Node[];
          // `"APP-12345678" as const` is the literal itself; only the literal is a code to rewrite.
          const codeNode = codeArg ? unwrapTs(codeArg) : codeArg;
          const code = staticString(codeNode);
          const hasInner = Boolean(inner && inner.type !== "SpreadElement");
          // Record even incomplete (1-arg) or dynamic-code identify() calls with an empty code so
          // `check` flags them as `invalid-identifier` instead of silently skipping them.
          identified.push({
            line: node.loc.start.line,
            column: node.loc.start.column + 1,
            symbol: enclosingSymbol(ancestors),
            code: code ?? "",
            start: hasInner ? inner!.start : node.start,
            end: hasInner ? inner!.end : node.end,
            codeStart: code !== null ? codeNode!.start : null,
            codeEnd: code !== null ? codeNode!.end : null,
            inner: hasInner ? extractExpr(inner, findEnclosingFn(ancestors)) : null,
          });
        } else if (node.arguments.length >= 1) {
          // Promise.reject(<error>), or reject(<error>) where reject is a Promise executor's parameter.
          const callee = node.callee as Node;
          const isExecutorReject =
            callee.type === "Identifier" && rejectParams.has(scope.resolve(callee.name, callee.start)?.declStart ?? -1);
          if (isPromiseReject(callee, scope) || isExecutorReject) {
            const path = [...ancestors, node];
            const expr = extractExpr(node.arguments[0] as Node | undefined, findEnclosingFn(path));
            if (expr) values.push({ expr, symbol: enclosingSymbol(path) });
          }
        }
        break;
      case "MetaProperty":
        if (node.meta?.name === "import") hasEsmSyntax = true;
        break;
      case "VariableDeclarator":
        if (node.id?.type === "Identifier" && constInits.has(node.id.start)) {
          declaratorAncestors.set(node.id.start, [...ancestors, node]);
        }
        break;
      case "ThrowStatement": {
        const path = [...ancestors, node];
        const symbol = enclosingSymbol(path);
        const argNode = node.argument as Node | undefined;
        const e = argNode ? unwrapTs(argNode) : null;
        const expr = extractExpr(argNode, findEnclosingFn(path));
        if (expr) values.push({ expr, symbol });
        throws.push({
          line: node.loc.start.line,
          column: node.loc.start.column + 1,
          symbol,
          expression: e ? truncateExpr(source, e.start, e.end) : "",
          arg: expr,
          ignored: isIgnoredLine(node.loc.start.line),
          fallbackSkip: throwFallbackSkip(e),
        });
        break;
      }
      case "NewExpression": {
        const rejectParam = executorRejectParam(node, scope);
        if (rejectParam !== null) rejectParams.add(rejectParam);
        if (freshBranches && potentialFreshStarts.has(node.start)) {
          const path = [...ancestors, node];
          const expr = extractExpr(node, findEnclosingFn(path));
          if (expr) freshBranches.set(node.start, { expr, symbol: enclosingSymbol(path) });
        }
        break;
      }
    }

    ancestors.push(node);
    forEachChild(node, visitNode);
    ancestors.pop();
  };
  visitNode(program);

  // Extract compact descriptors only for `const` initializers reachable from throws/rejects.
  // A Set visits entries added while iterating, so chained held `const`s are followed too.
  let constCandidates: Map<number, ConstInitCandidate> | null = null;
  if (neededConsts.size > 0) {
    constCandidates = new Map();
    for (const decl of neededConsts) {
      const init = constInits.get(decl);
      if (!init) continue;
      const declPath = declaratorAncestors.get(decl) ?? [];
      const e = unwrapTs(init);
      const followInHeld =
        e.type === "ConditionalExpression" ||
        e.type === "NewExpression" ||
        e.type === "CallExpression" ||
        e.type === "Identifier";
      constCandidates.set(decl, {
        expr: extractExpr(init, findEnclosingFn(declPath)),
        symbol: enclosingSymbol(declPath),
        followInHeld,
      });
    }
  }

  for (const name of scope.declaredNames()) namesUsed.add(name);

  let moduleKind: FileScan["moduleKind"] = "unknown";
  // The extension decides first: a `.cts` file may hold `import type` and is still CommonJS.
  if (/\.(mjs|mts)$/.test(file)) moduleKind = "esm";
  else if (/\.(cjs|cts)$/.test(file)) moduleKind = "cjs";
  else if (hasEsmSyntax) moduleKind = "esm";
  else if (hasRequire) moduleKind = "cjs";

  const markSites: ErrorSite[] = marks.map((m) => markToSite(file, m, enclosingSymbol(ancestorsAt(program, m.anchor))));

  const insertion = importInsertion(program, source);

  return {
    facts,
    extracted: {
      file,
      source: includeSource ? source : "",
      identifyLocal,
      namesUsed,
      importInsertAt: insertion.at,
      importInsertPrefix: insertion.prefix,
      importInsertSuffix: insertion.suffix,
      moduleKind,
      ignoreLines,
      identified,
      values,
      throws,
      constCandidates,
      freshBranches,
      markSites,
    },
  };
}

/**
 * Scan one file. Pass the project's `index` so error classes and factories
 * imported from other scanned files are recognized; without it, only
 * declarations in this file are known.
 */
export function scanSource(
  file: string,
  source: string,
  index?: ErrorIndex,
  foreignIndex?: ForeignIndex,
  fresh?: ReadonlySet<number>,
): FileScan {
  const lang = languageOf(file);
  if (lang) return scanForeign(file, source, lang, foreignIndex);
  const { facts, extracted } = parseAndExtract(file, source, true);
  const own = index ? index.with(facts) : new ErrorIndex(new Map([[file, facts]]));
  const branches = new Map<string, Set<number>>();
  const result = resolveFile(extracted, own, branches);
  const starts = branches.get(file);
  if (starts?.size || fresh?.size) {
    const merged = new Set<number>(starts);
    if (fresh) {
      for (const s of fresh) merged.add(s);
    }
    addFreshBranches(result, extracted, own, merged);
  }
  return result;
}

type Classified =
  | { type: "site"; kind: string | null; message: string | null; messagePattern: string | null }
  | { type: "ambiguous"; reason: string }
  | { type: "ignore" };

function fromResolution(res: Resolution, message: string | null, pattern: string | null = null): Classified {
  if (res.ok) return { type: "site", kind: res.kind, message, messagePattern: message === null ? pattern : null };
  return "reason" in res ? { type: "ambiguous", reason: res.reason } : { type: "ignore" };
}

/** True when `node` is the identifier `name` and refers to the global, not a local declaration. */
function isGlobal(node: Node | undefined, name: string, scope: ScopeIndex): boolean {
  return node?.type === "Identifier" && node.name === name && scope.resolve(name, node.start) === null;
}

/** `Promise.reject`, where Promise is the global. */
function isPromiseReject(callee: Node, scope: ScopeIndex): boolean {
  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    isGlobal(callee.object, "Promise", scope) &&
    callee.property.type === "Identifier" &&
    callee.property.name === "reject"
  );
}

/** Position of the `reject` parameter of a `new Promise((resolve, reject) => ...)` executor, or null. */
function executorRejectParam(node: Node, scope: ScopeIndex): number | null {
  if (node.type !== "NewExpression" || !isGlobal(node.callee, "Promise", scope)) return null;
  const executor = node.arguments[0] as Node | undefined;
  const isFunction = executor?.type === "ArrowFunctionExpression" || executor?.type === "FunctionExpression";
  const param = isFunction ? executor.params[1] : null;
  return param?.type === "Identifier" ? param.start : null;
}

/**
 * Past a comment that ends the line at `at` (`import x from "y" // note`), so the
 * comment stays on its own statement's line. Otherwise `at` itself.
 */
function afterTrailingComment(source: string, at: number): number {
  const eol = source.indexOf("\n", at);
  const end = eol < 0 ? source.length : source[eol - 1] === "\r" ? eol - 1 : eol;
  const rest = source.slice(at, end);
  return onlyComments(rest) ? end : at;
}

/** True when `text` is whitespace and at least one comment (block comments, then optionally a line comment). Linear time. */
function onlyComments(text: string): boolean {
  let i = 0;
  let sawComment = false;
  for (;;) {
    while (text[i] === " " || text[i] === "\t") i++;
    if (i >= text.length) return sawComment;
    if (text.startsWith("//", i)) return true;
    if (!text.startsWith("/*", i)) return false;
    const close = text.indexOf("*/", i + 2);
    if (close < 0) return false;
    sawComment = true;
    i = close + 2;
  }
}

/**
 * Where an import/require would go: after the last top-level import,
 * otherwise after directives ("use client", "use strict"), otherwise before
 * the first statement (after any leading comments/shebang).
 */
function importInsertion(program: Node, source: string): { at: number; prefix: string; suffix: string } {
  const body = program.body as Node[];
  const directives = (program.directives ?? []) as Node[];
  const lastImport = [...body].reverse().find((s) => s.type === "ImportDeclaration");
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  if (lastImport) return { at: afterTrailingComment(source, lastImport.end!), prefix: eol, suffix: "" };
  if (directives.length > 0)
    return { at: afterTrailingComment(source, directives[directives.length - 1]!.end!), prefix: eol, suffix: "" };
  if (body.length > 0) return { at: attachedCommentsStart(body[0]!, source), prefix: "", suffix: eol + eol };
  return { at: source.length, prefix: eol, suffix: "" };
}

/**
 * Where a statement's own leading comments start (`// @ts-expect-error`, `// eslint-disable-next-line`,
 * JSDoc): the comments that touch it with no blank line between. An import inserted at the statement
 * itself would split them from it. A header comment set off by a blank line is not attached.
 */
function attachedCommentsStart(statement: Node, source: string): number {
  let start = statement.start!;
  const comments = ((statement.leadingComments ?? []) as Node[]).filter((c) => c.end! <= start);
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i]!;
    if (/\n[ \t]*\r?\n/.test(source.slice(c.end!, start))) break;
    start = c.start!;
  }
  return start;
}

const PRIMITIVE_NODES = new Set([
  "StringLiteral",
  "NumericLiteral",
  "BooleanLiteral",
  "NullLiteral",
  "BigIntLiteral",
  "TemplateLiteral",
  "BinaryExpression",
  "RegExpLiteral",
]);

function addFreshBranches(
  result: FileScan,
  extracted: ExtractedFile,
  index: ErrorIndex,
  starts: ReadonlySet<number>,
): void {
  const extra = resolveFile(extracted, index, undefined, starts);
  result.sites = extra.sites;
  result.throws = extra.throws;
}

function resolveFile(
  extracted: ExtractedFile,
  index: ErrorIndex,
  requests?: Map<string, Set<number>>,
  fresh?: ReadonlySet<number>,
): FileScan {
  const {
    file,
    source,
    identifyLocal,
    namesUsed,
    ignoreLines,
    identified,
    values,
    throws: throwCands,
    constCandidates,
    freshBranches,
    markSites,
  } = extracted;

  /** A `new` whose constructor is one of several: an error site only when every one is a known error class. */
  const classifyBranches = (e: Extract<ExprCandidate, { kind: "new" }>, branchRefs: (Ref | null)[]): Classified => {
    const kinds = new Set<string | null>();
    for (const ref of branchRefs) {
      if (!ref)
        return { type: "ambiguous", reason: "a constructor in the conditional is not a name or a property of a name" };
      const res = index.constructs(ref);
      if (!res.ok) {
        return {
          type: "ambiguous",
          reason:
            "reason" in res
              ? `a constructor in the conditional is ambiguous: ${res.reason}`
              : "a constructor in the conditional is already identified",
        };
      }
      kinds.add(res.kind);
    }
    const kind = kinds.size === 1 ? [...kinds][0]! : null;
    // The message is known when every possible class takes it from the same argument.
    const positions = new Set([...kinds].map((k) => (k ? messageArgument(k) : 0)));
    const arg = positions.size === 1 ? ([...positions][0] === 1 ? e.arg1 : e.arg0) : undefined;
    return fromResolution({ ok: true, kind }, arg?.message ?? null, arg?.messagePattern ?? null);
  };

  /** `mark(new Error("x"))` where `mark` is a function that returns its argument: that argument. */
  const passedThrough = (e: ExprCandidate): ExprCandidate | null => {
    if (e.kind !== "call") return null;
    const at = e.ref ? index.passesThrough(e.ref) : null;
    return at === null ? null : (e.callArgs[at] ?? null);
  };

  /** Does this expression create a new error object? */
  const classifyExpr = (e: ExprCandidate | null): Classified => {
    if (!e) return { type: "ignore" };
    if (e.kind === "new") {
      if (e.branchRefs) return classifyBranches(e, e.branchRefs);
      if (!e.ref) return { type: "ambiguous", reason: "the constructor is not a name or a property of a name" };
      const res = index.constructs(e.ref);
      const pos = res.ok && res.kind ? messageArgument(res.kind) : 0;
      const arg = pos === 1 ? e.arg1 : e.arg0;
      return fromResolution(res, arg.message, arg.messagePattern);
    }
    if (e.kind === "object-assign") {
      return classifyExpr(e.inner);
    }
    if (e.kind === "call") {
      if (!e.ref) return { type: "ambiguous", reason: "the function is not a name or a property of a name" };
      // `mark(new Error("x"))` where `mark` returns its argument: the error is the argument.
      const through = passedThrough(e);
      if (through) return classifyExpr(through);
      return fromResolution(index.creates(e.ref), e.builtinMsg?.message ?? null, e.builtinMsg?.messagePattern ?? null);
    }
    // Rethrows (`throw err`), awaits, conditionals, identify() and other values are not error sites.
    return { type: "ignore" };
  };

  const sites: ErrorSite[] = [];
  const ambiguous: AmbiguousSite[] = [];
  const ambiguousStart = new Map<AmbiguousSite, number>();

  /** Thrown or rejected `const` variables, by declaration position. */
  const heldErrors = new Set<number>();
  /** Held `const` variables whose throw/reject site had `// callsign-track`. */
  const trackedHeldErrors = new Set<number>();

  /** An expression that may raise an error: record it as a site to identify, or as ambiguous. */
  const consider = (e: ExprCandidate, symbol: string | null, forceTrack = false) => {
    if (e.kind !== "new" && e.kind !== "call" && e.kind !== "object-assign") return;
    // `// callsign-ignore` on the line above (or at the end of the same line) skips the location.
    if (e.ignored) return;
    const c = classifyExpr(e);
    if (c.type === "ignore") return;
    if (c.type === "ambiguous") {
      // `// callsign-track` opts an ambiguous error location into `generate` (unless ignored).
      if (e.tracked || forceTrack) {
        sites.push({
          file,
          line: e.line,
          column: e.column,
          kind: null,
          symbol,
          message: null,
          messagePattern: null,
          code: null,
          start: e.start,
          end: e.end,
          identifyUsable: e.identifyUsable,
          codeStart: null,
          codeEnd: null,
        });
        return;
      }
      if (requests && e.kind === "call" && e.firstArgIsIdentifier && e.ref) {
        const target = index.freshBranches(e.ref);
        if (target) {
          const starts = requests.get(target.file) ?? new Set<number>();
          for (const start of target.starts) starts.add(start);
          requests.set(target.file, starts);
        }
      }
      const site: AmbiguousSite = {
        file,
        line: e.line,
        column: e.column,
        symbol,
        expression: e.expression,
        reason: c.reason,
      };
      ambiguous.push(site);
      ambiguousStart.set(site, e.start);
      return;
    }
    sites.push({
      file,
      line: e.line,
      column: e.column,
      kind: c.kind,
      symbol,
      message: c.message,
      messagePattern: c.messagePattern,
      code: null,
      start: e.start,
      end: e.end,
      identifyUsable: e.identifyUsable,
      codeStart: null,
      codeEnd: null,
    });
  };

  /**
   * A thrown or rejected value: an error expression, each branch of `a ? b : c`, or a
   * `const` holding one (`const err = new Error(); err.status = 404; throw err;`), whose
   * initializer becomes the site. Other values (`throw err` from a catch) are rethrows.
   */
  const considerValue = (e: ExprCandidate | null, symbol: string | null, forceTrack = false) => {
    if (!e) return;
    if (e.kind === "conditional") {
      considerValue(e.consequent, symbol, forceTrack);
      considerValue(e.alternate, symbol, forceTrack);
      return;
    }
    if (e.kind === "identifier") {
      // `// callsign-ignore` above `throw err` leaves the variable's initializer alone.
      if (e.ignored) return;
      if (e.isLocalConst && e.declStart !== null) {
        heldErrors.add(e.declStart);
        if (e.tracked || forceTrack) trackedHeldErrors.add(e.declStart);
      }
      return;
    }
    // A wrapper that returns its argument: the error is what is passed in, and that is what gets identified.
    const through = passedThrough(e);
    if (through) return considerValue(through, symbol, forceTrack || (e.kind === "call" && e.tracked && !e.ignored));
    consider(e, symbol, forceTrack);
  };

  for (const cand of identified) {
    const c = classifyExpr(cand.inner);
    sites.push({
      file,
      line: cand.line,
      column: cand.column,
      kind: c.type === "site" ? c.kind : null,
      symbol: cand.symbol,
      message: c.type === "site" ? c.message : null,
      messagePattern: c.type === "site" ? c.messagePattern : null,
      code: cand.code,
      start: cand.start,
      end: cand.end,
      identifyUsable: true,
      codeStart: cand.codeStart,
      codeEnd: cand.codeEnd,
    });
  }

  for (const v of values) {
    considerValue(v.expr, v.symbol);
  }

  // After the walk, so a variable declared below the function that throws it is known.
  // A Set visits entries added while iterating, so `const a = c ? b : new X()` with a held `b` is followed too.
  for (const decl of heldErrors) {
    const cand = constCandidates?.get(decl);
    if (cand?.followInHeld) considerValue(cand.expr, cand.symbol, trackedHeldErrors.has(decl));
  }

  for (const start of fresh ?? []) {
    if (sites.some((site) => site.start === start)) continue;
    const cand = freshBranches?.get(start);
    if (cand) consider(cand.expr, cand.symbol);
  }

  /** Source ranges whose sites and ambiguities belong to a thrown value, following held `const`s and `?:` branches. */
  const thrownRanges = (
    e: ExprCandidate | null,
    ranges: [number, number, number][] = [],
    seen = new Set<number>(),
  ): [number, number, number][] => {
    if (!e) return ranges;
    ranges.push([e.start, e.end, e.line]);
    const through = passedThrough(e);
    if (through) thrownRanges(through, ranges, seen);
    else if (e.kind === "conditional") {
      thrownRanges(e.consequent, ranges, seen);
      thrownRanges(e.alternate, ranges, seen);
    } else if (e.kind === "identifier") {
      if (e.declStart !== null && heldErrors.has(e.declStart) && !seen.has(e.declStart)) {
        seen.add(e.declStart);
        thrownRanges(constCandidates?.get(e.declStart)?.expr ?? null, ranges, seen);
      }
    }
    return ranges;
  };

  /** What became of one `throw` statement: registered, unregistered, ambiguous or skipped (with why). */
  const accountForThrow = (t: ThrowCandidate): ThrowAccount => {
    const ranges = thrownRanges(t.arg);
    const inside = (start: number) => ranges.some(([a, b]) => start >= a && start < b);
    const mySites = sites.filter((s) => inside(s.start));
    const myAmbiguous = ambiguous.filter((a) => inside(ambiguousStart.get(a)!));
    const base = {
      file,
      line: t.line,
      column: t.column,
      symbol: t.symbol,
      expression: t.expression,
    };
    if (myAmbiguous.length)
      return { ...base, outcome: "ambiguous", skipKind: null, reason: myAmbiguous[0]!.reason, codes: [] };
    if (mySites.length) {
      const codes = mySites.map((s) => s.code).filter((c): c is string => c !== null && c.length > 0);
      const outcome = codes.length === mySites.length ? "registered" : "unregistered";
      return { ...base, outcome, skipKind: null, reason: null, codes: outcome === "registered" ? codes : [] };
    }
    const skip = (skipKind: SkipKind, reason: string): ThrowAccount => ({
      ...base,
      outcome: "skipped",
      skipKind,
      reason,
      codes: [],
    });
    // The throw itself, or a value it follows (a held `const`'s initializer), is marked // callsign-ignore.
    if (t.ignored || ranges.some(([, , line]) => ignoreLines.has(line) || ignoreLines.has(line - 1))) {
      return skip("ignored", "the line is marked // callsign-ignore");
    }
    return skip(t.fallbackSkip.skipKind, t.fallbackSkip.reason);
  };

  const throws = throwCands.map(accountForThrow);

  for (const m of markSites) sites.push(m);

  sites.sort((a, b) => a.start - b.start);
  ambiguous.sort((a, b) => a.line - b.line || a.column - b.column);
  return {
    file,
    source,
    sites,
    ambiguous,
    throws,
    identifyLocal,
    isNameFree: (name) => !namesUsed.has(name),
    importInsertAt: extracted.importInsertAt,
    importInsertPrefix: extracted.importInsertPrefix,
    importInsertSuffix: extracted.importInsertSuffix,
    moduleKind: extracted.moduleKind,
  };
}

/** The program-level binding name of the runtime identify(), if any. */
function collectTopLevelIdentify(program: Node, scope: ScopeIndex): string | null {
  for (const stmt of program.body as Node[]) {
    if (stmt.type === "ImportDeclaration") {
      for (const spec of stmt.specifiers as Node[]) {
        const b = scope.resolve(spec.local.name, spec.local.start);
        if (b?.runtimeIdentify && b.declStart === spec.local.start) return spec.local.name;
      }
    }
    if (stmt.type === "VariableDeclaration") {
      for (const decl of stmt.declarations as Node[]) {
        if (decl.id?.type !== "ObjectPattern") continue;
        for (const prop of decl.id.properties as Node[]) {
          if (prop.type !== "ObjectProperty" || prop.value?.type !== "Identifier") continue;
          const b = scope.resolve(prop.value.name, prop.value.start);
          if (b?.runtimeIdentify && b.declStart === prop.value.start) return prop.value.name;
        }
      }
    }
  }
  return null;
}
