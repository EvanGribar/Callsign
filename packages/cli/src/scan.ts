import type { SkipKind, ThrowAccount } from "./throws.js";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, posix, relative, resolve } from "node:path";
import { parse, type ParserPlugin } from "@babel/parser";
import ignore, { type Ignore } from "ignore";
import { globSync } from "tinyglobby";
import { insideRootChecker, isInsideRoot } from "./boundary.js";
import { CONFIG_FILE, ConfigError, loadConfig, RUNTIME_MODULE, type LoadedConfig } from "./config.js";
import { messagePattern, staticString, unwrapTs, type Node } from "./ast.js";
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
import { ancestorsAt, collectMarks, FAILURE_SITE, MARK_KIND, type FailureMark } from "./failure-marks.js";
import { createFailureCollector, isFailureFile, scanFailureAst, type FailureCollector, type FailureReport, type RawComment } from "./failures.js";
import { toPosix } from "./util.js";
import { workspaceModules } from "./workspaces.js";
import { languageOf } from "./languages/catalog.js";
import { buildForeignIndex, foreignFacts, scanForeign, type ForeignFacts, type ForeignIndex } from "./languages/foreign.js";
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
}

export interface ScanProblem {
  file: string;
  message: string;
}

export interface ScanProjectOptions {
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
  return discoverFilesSync(loaded);
}

/**
 * Directories below the root that have their own callsign.config.json: separate
 * projects (e.g. workspace packages), whose files this project leaves alone.
 */
export function nestedProjects(loaded: LoadedConfig): string[] {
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

function discoverFilesSync(loaded: LoadedConfig): string[] {
  const nested = nestedProjects(loaded).map((d) => `${d}/`);
  const files = globSync(loaded.config.include, {
    cwd: loaded.root,
    ignore: ["**/.git/**", ...loaded.exclude],
    onlyFiles: true,
    dot: false,
    expandDirectories: false,
    followSymbolicLinks: false,
  });
  // Never read or rewrite anything outside the project, or reached through a symlink
  // (a symlink can point outside the root, or alias a file that is already scanned).
  const insideRoot = insideRootChecker(loaded.root, { rejectSymlinks: true });
  const normalized = files
    .map(toPosix)
    .filter((f) => {
      const abs = join(loaded.root, f);
      return insideRoot(abs) && !nested.some((d) => f.startsWith(d));
    });
  const filtered = loaded.config.gitignore ? applyGitignore(loaded, normalized) : normalized;
  return filtered.sort();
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
function applyGitignore(loaded: LoadedConfig, files: string[]): string[] {
  const ignoreFiles = globSync(["**/.gitignore"], {
    cwd: loaded.root,
    ignore: ["**/.git/**", "**/node_modules/**"],
    dot: true,
    onlyFiles: true,
    expandDirectories: false,
    followSymbolicLinks: false,
  });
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
  if (repoRoot && repoRoot !== rootAbs) addIgnoreFile(join(repoRoot, ".git/info/exclude"), { dir: "", base: baseFrom(repoRoot) });
  else if (isInsideRoot(loaded.root, join(loaded.root, ".git/info/exclude"))) addIgnoreFile(join(loaded.root, ".git/info/exclude"), { dir: "" });
  for (const d of above) addIgnoreFile(join(d, ".gitignore"), { dir: "", base: baseFrom(d) });
  for (const f of ignoreFiles.map(toPosix)) {
    const dir = f.slice(0, f.length - ".gitignore".length);
    const path = join(loaded.root, f);
    if (!isInsideRoot(loaded.root, path)) continue;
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

export async function scanProject(loaded: LoadedConfig, options: ScanProjectOptions = {}): Promise<ScanResult> {
  const fileNames = discoverFilesSync(loaded);
  const reads = await readSources(loaded.root, fileNames);
  const failureCollector = options.failures ? createFailureCollector() : undefined;
  const { parsed, foreign, problems, index } = indexProjectFrom(loaded, fileNames, reads, new Map(), failureCollector);
  const foreignIndex = buildForeignIndex(foreign.map((f) => f.facts), loaded.config.errorClasses);
  const branches = new Map<string, Set<number>>();
  const jsFiles = parsed.map((p) => {
    const tree = p.tree ?? parseFile(p.file, p.source);
    p.tree = undefined;
    return classify(tree, index, branches);
  });
  // An importing file may be visited after its helper. Resolve those references once.
  for (const f of jsFiles) {
    const starts = branches.get(f.file);
    if (starts?.size) addFreshBranches(f, parseFile(f.file, f.source), index, starts);
  }
  const files = [...jsFiles, ...foreign.map((f) => scanForeign(f.file, f.source, languageOf(f.file)!, foreignIndex))].sort((a, b) =>
    a.file < b.file ? -1 : a.file > b.file ? 1 : 0,
  );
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
function indexProject(loaded: LoadedConfig, cache: IndexCache): { parsed: IndexedSource[]; foreign: ForeignFile[]; problems: ScanProblem[]; index: ErrorIndex } {
  const fileNames = discoverFilesSync(loaded);
  return indexProjectFrom(loaded, fileNames, readSourcesSync(loaded.root, fileNames), cache);
}

function indexProjectFrom(
  loaded: LoadedConfig,
  fileNames: string[],
  reads: SourceRead[],
  cache: IndexCache,
  failureCollector?: FailureCollector,
): { parsed: IndexedSource[]; foreign: ForeignFile[]; problems: ScanProblem[]; index: ErrorIndex } {
  const parsed: IndexedSource[] = [];
  const foreign: ForeignFile[] = [];
  const problems: ScanProblem[] = [];
  for (let i = 0; i < fileNames.length; i++) {
    const file = fileNames[i]!;
    const read = reads[i]!;
    const trackFailure = failureCollector !== undefined && isFailureFile(file);
    if (read.error !== undefined) {
      const message = `Unreadable file: ${read.error}`;
      problems.push({ file, message });
      if (trackFailure) failureCollector.recordProblem(file, message);
      continue;
    }
    const source = read.source;
    const lang = languageOf(file);
    if (lang) {
      // Any other language: read by the lexer, which never fails.
      foreign.push({ file, source, facts: foreignFacts(source, lang) });
      continue;
    }
    try {
      const tree = parseFile(file, source);
      if (trackFailure) {
        failureCollector.record(scanFailureAst(file, source, tree.program, tree.comments));
      }
      tree.comments = undefined;
      parsed.push({ file, source, facts: tree.facts, tree: parsed.length < MAX_CACHED_TREES ? tree : undefined });
    } catch (err) {
      const message = `Parse error: ${(err as Error).message}`;
      problems.push({ file, message });
      if (trackFailure) failureCollector.recordProblem(file, message);
    }
  }
  const index = new ErrorIndex(new Map(parsed.map((p) => [p.file, p.facts])), {
    aliases: aliasResolver(loaded.root, loaded.config.tsconfig),
    packages: packageErrors(loaded.config.packageErrors),
    workspace: workspaceHook(loaded, cache),
  });
  return { parsed, foreign, problems, index };
}

/** A file in a language other than JavaScript, read but not yet classified. */
interface ForeignFile {
  file: string;
  source: string;
  facts: ForeignFacts;
}

/**
 * Follow imports of other workspace packages by name. A package inside this
 * project resolves to its scanned files; one outside it is indexed on demand
 * (read only, with its own config when it has one) and asked about the export.
 */
function workspaceHook(loaded: LoadedConfig, cache: IndexCache): WorkspaceHook | null {
  const modules = workspaceModules(loaded.root, () => nestedProjects(loaded));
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
      if (!index) return { ok: false, reason: `${where} is part of a cycle of workspace packages importing each other` };
      const entry = pkg.candidates.map((c) => index.findFile(c)).find((f) => f !== null);
      if (!entry) return { ok: false, reason: `Callsign could not find the source file of ${where}` };
      const [first, ...rest] = path.split(".");
      let ref: Ref = { t: "import", file: entry, source: `./${posix.basename(entry)}`, imported: first! };
      for (const prop of rest) ref = { t: "member", base: ref, prop };
      const res = want === "class" ? index.constructs(ref) : index.creates(ref);
      return res.ok || ("identified" in res && res.identified) ? res : { ok: false, reason: `in ${where}, ${"reason" in res ? res.reason : ""}` };
    },
  };
}

export function pluginsFor(file: string): ParserPlugin[] {
  // Decorators (NestJS, TypeORM, Angular, MobX) are common enough to always enable.
  if (/\.(ts|mts|cts)$/.test(file)) return ["typescript", "decorators"];
  if (/\.tsx$/.test(file)) return ["typescript", "jsx", "decorators"];
  return ["jsx", "decorators"];
}

/**
 * Errors Babel reports that leave a complete, correct syntax tree, so the file can
 * still be analyzed: TypeScript parameter decorators (`constructor(@Inject() x)`,
 * which only the legacy decorators proposal defines), and a name declared twice,
 * which Babel flags for valid TypeScript such as a `declare global { var x }` beside
 * `export const x` (scope analysis already treats such names as unknown).
 */
export const RECOVERABLE = new Set(["UnsupportedParameterDecorator", "VarRedeclaration"]);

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
  if ((parent.type === "ObjectProperty" || parent.type === "ClassProperty") && parent.value === node) return keyName(parent.key);
  if (parent.type === "AssignmentExpression" && parent.left?.type === "MemberExpression") return keyName(parent.left.property);
  if (parent.type === "ExportDefaultDeclaration") return "default";
  return null;
}

// Keep the cross-file facts for every source, but bound the number of live Babel trees.
// Reparse overflow from the same source snapshot only after the index is complete.
type IndexedSource = Pick<ParsedFile, "file" | "source" | "facts"> & { tree?: ParsedFile };
const MAX_CACHED_TREES = 512;

interface ParsedFile {
  file: string;
  source: string;
  program: Node;
  scope: ScopeIndex;
  identifyLocal: string | null;
  /** Whether a callee is the runtime's identify(), as imported in this file. */
  isRuntimeIdentify: (callee: Node | undefined) => boolean;
  facts: FileFacts;
  /** `const x = <init>`: declaration position -> initializer. */
  constInits: Map<number, Node>;
  /** Lines with a `callsign-ignore` comment: an error location on that line or the next is skipped. */
  ignoreLines: Set<number>;
  /** Explicit `// callsign:failure` marks. */
  marks: FailureMark[];
  /** Raw Babel comments, cleared immediately after optional failure analysis. */
  comments?: RawComment[];
}

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod", "ClassPrivateMethod"]);

/** Comment text that skips the next error location: `// callsign-ignore` (optionally followed by a reason). */
const IGNORE_COMMENT = /^\s*\*?\s*callsign-ignore\b/;

function parseFile(file: string, source: string): ParsedFile {
  const ast = parse(source, {
    sourceType: "unambiguous",
    plugins: pluginsFor(file),
    errorRecovery: true,
  }) as unknown as { program: Node; errors?: { reasonCode?: string }[]; comments?: Node[] };
  const fatal = (ast.errors ?? []).find((e) => !RECOVERABLE.has(e.reasonCode ?? ""));
  if (fatal) throw fatal;
  const ignoreLines = new Set<number>();
  for (const c of ast.comments ?? []) {
    if (IGNORE_COMMENT.test(c.value as string)) ignoreLines.add((c.loc as unknown as { end: { line: number } }).end.line);
  }
  const program = ast.program;
  const scope = new ScopeIndex(collectBindings(program, RUNTIME_MODULE));
  const constInits = new Map<number, Node>();
  const isRuntimeIdentify = (callee: Node | undefined) => {
    if (callee?.type === "Identifier") return scope.resolve(callee.name, callee.start)?.runtimeIdentify === true;
    // `rt.identify(...)` where `rt` is `import * as rt from "@callsign/runtime"` or `const rt = require("@callsign/runtime")`.
    if (callee?.type !== "MemberExpression" || callee.computed || callee.object?.type !== "Identifier") return false;
    if (callee.property?.type !== "Identifier" || callee.property.name !== "identify") return false;
    const from = scope.resolve(callee.object.name, callee.object.start)?.import;
    return from !== undefined && from.imported === "*" && isRuntimeSource(from.source, RUNTIME_MODULE) && !from.omit?.includes("identify");
  };
  return {
    file,
    source,
    program,
    scope,
    identifyLocal: collectTopLevelIdentify(program, scope),
    isRuntimeIdentify,
    facts: collectFacts(program, scope, file, isRuntimeIdentify, constInits),
    constInits,
    ignoreLines,
    marks: collectMarks(ast.comments ?? [], source),
    comments: ast.comments as unknown as RawComment[] | undefined,
  };
}

/**
 * Scan one file. Pass the project's `index` so error classes and factories
 * imported from other scanned files are recognized; without it, only
 * declarations in this file are known.
 */
export function scanSource(file: string, source: string, index?: ErrorIndex, foreignIndex?: ForeignIndex): FileScan {
  const lang = languageOf(file);
  if (lang) return scanForeign(file, source, lang, foreignIndex);
  const parsed = parseFile(file, source);
  const own = index ? index.with(parsed.facts) : new ErrorIndex(new Map([[file, parsed.facts]]));
  const branches = new Map<string, Set<number>>();
  const result = classify(parsed, own, branches);
  const starts = branches.get(file);
  if (starts) addFreshBranches(result, parsed, own, starts);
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
  if (directives.length > 0) return { at: afterTrailingComment(source, directives[directives.length - 1]!.end!), prefix: eol, suffix: "" };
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

const PRIMITIVE_NODES = new Set(["StringLiteral", "NumericLiteral", "BooleanLiteral", "NullLiteral", "BigIntLiteral", "TemplateLiteral", "BinaryExpression", "RegExpLiteral"]);

function freeNameCheck(names: Set<string>, scope: ScopeIndex): (name: string) => boolean {
  for (const name of scope.declaredNames()) names.add(name);
  return (name) => !names.has(name);
}

function addFreshBranches(result: FileScan, parsed: ParsedFile, index: ErrorIndex, starts: Set<number>): void {
  const extra = classify(parsed, index, undefined, starts);
  result.sites = extra.sites;
  result.throws = extra.throws;
}

function classify(parsed: ParsedFile, index: ErrorIndex, requests?: Map<string, Set<number>>, fresh?: Set<number>): FileScan {
  const { file, source, program, scope, identifyLocal, isRuntimeIdentify, constInits, ignoreLines, marks } = parsed;

  /**
   * `new (a ?? B)(...)`, `new (a || B)(...)`, `new (c ? A : B)(...)`: the constructors it may be,
   * or null when the callee is not a conditional or logical expression.
   */
  const constructorBranches = (callee: Node): Node[] | null => {
    const c = unwrapTs(callee);
    if (c.type === "ConditionalExpression") return [c.consequent, c.alternate].flatMap((b: Node) => constructorBranches(b) ?? [unwrapTs(b)]);
    if (c.type === "LogicalExpression" && (c.operator === "??" || c.operator === "||")) {
      return [c.left, c.right].flatMap((b: Node) => constructorBranches(b) ?? [unwrapTs(b)]);
    }
    return null;
  };

  /** A `new` whose constructor is one of several: an error site only when every one is a known error class. */
  const classifyBranches = (e: Node, branches: Node[]): Classified => {
    const kinds = new Set<string | null>();
    for (const b of branches) {
      // Optional access can only supply a constructor when the member exists.
      // Resolve that member normally, including property-write and shadowing checks.
      const binding = b.type === "Identifier" ? scope.resolve(b.name, b.start) : null;
      const branch = binding?.immediateValue && !scope.mutable.has(binding.declStart)
        ? binding.immediateValue : b;
      const ref = calleeRef(branch.type === "OptionalMemberExpression" ? { ...branch, type: "MemberExpression" } : branch, scope, file);
      if (!ref) return { type: "ambiguous", reason: "a constructor in the conditional is not a name or a property of a name" };
      const res = index.constructs(ref);
      if (!res.ok) {
        return { type: "ambiguous", reason: "reason" in res ? `a constructor in the conditional is ambiguous: ${res.reason}` : "a constructor in the conditional is already identified" };
      }
      kinds.add(res.kind);
    }
    const kind = kinds.size === 1 ? [...kinds][0]! : null;
    // The message is known when every possible class takes it from the same argument.
    const positions = new Set([...kinds].map((k) => (k ? messageArgument(k) : 0)));
    const arg = positions.size === 1 ? (e.arguments[[...positions][0]!] as Node | undefined) : undefined;
    return fromResolution({ ok: true, kind }, staticString(arg), messagePattern(arg));
  };

  /** `mark(new Error("x"))` where `mark` is a function that returns its argument: that argument. */
  const passedThrough = (e: Node): Node | undefined => {
    if (e.type !== "CallExpression" || isRuntimeIdentify(e.callee) || isObjectAssign(e, scope)) return undefined;
    const ref = calleeRef(e.callee, scope, file);
    const at = ref ? index.passesThrough(ref) : null;
    return at === null ? undefined : (e.arguments[at] as Node | undefined) ?? undefined;
  };

  /** Does this expression create a new error object? */
  const classifyExpr = (raw: Node | undefined): Classified => {
    if (!raw || raw.type === "SpreadElement") return { type: "ignore" };
    const e = unwrapTs(raw);
    if (e.type === "NewExpression") {
      const branches = constructorBranches(e.callee);
      if (branches) return classifyBranches(e, branches);
      const ref = calleeRef(e.callee, scope, file);
      if (!ref) return { type: "ambiguous", reason: "the constructor is not a name or a property of a name" };
      const res = index.constructs(ref);
      const arg = e.arguments[res.ok && res.kind ? messageArgument(res.kind) : 0] as Node | undefined;
      return fromResolution(res, staticString(arg), messagePattern(arg));
    }
    if (e.type === "CallExpression") {
      if (isRuntimeIdentify(e.callee)) return { type: "ignore" };
      // `Object.assign(new Error("x"), { status: 404 })` returns the new error.
      if (isObjectAssign(e, scope)) return classifyExpr(e.arguments[0]);
      const ref = calleeRef(e.callee, scope, file);
      if (!ref) return { type: "ambiguous", reason: "the function is not a name or a property of a name" };
      // `mark(new Error("x"))` where `mark` returns its argument: the error is the argument.
      const through = passedThrough(e);
      if (through) return classifyExpr(through);
      const builtin = e.callee.type === "Identifier" && ref.t === "global" && CALLABLE_CONSTRUCTORS.has(e.callee.name);
      const arg = builtin ? (e.arguments[messageArgument(e.callee.name)] as Node | undefined) : undefined;
      return fromResolution(index.creates(ref), staticString(arg), messagePattern(arg));
    }
    // Rethrows (`throw err`), awaits, conditionals and other values are not error sites.
    return { type: "ignore" };
  };

  // ES module signals: import/export declarations, import.meta, or top-level await
  // (Babel's "unambiguous" mode reports these as sourceType "module").
  let hasEsmSyntax = program.sourceType === "module";
  let hasRequire = false;
  // Positions of `reject` parameters of `new Promise((resolve, reject) => ...)` executors.
  const rejectParams = new Set<number>();
  const sites: ErrorSite[] = [];
  const ambiguous: AmbiguousSite[] = [];
  const ambiguousStart = new Map<AmbiguousSite, number>();
  const throwNodes: { node: Node; ancestors: Node[] }[] = [];
  const namesUsed = new Set<string>();

  const position = (node: Node) => ({ file, line: node.loc.start.line, column: node.loc.start.column + 1 });

  /** Thrown or rejected `const` variables, by declaration position. */
  const heldErrors = new Set<number>();
  const declaratorAncestors = new Map<number, Node[]>();

  /**
   * A thrown or rejected value: an error expression, each branch of `a ? b : c`, or a
   * `const` holding one (`const err = new Error(); err.status = 404; throw err;`), whose
   * initializer becomes the site. Other values (`throw err` from a catch) are rethrows.
   */
  const considerValue = (raw: Node | undefined, ancestors: Node[]) => {
    if (!raw || raw.type === "SpreadElement") return;
    const e = unwrapTs(raw);
    if (e.type === "ConditionalExpression") {
      considerValue(e.consequent, ancestors);
      considerValue(e.alternate, ancestors);
      return;
    }
    if (e.type === "Identifier") {
      // `// callsign-ignore` above `throw err` leaves the variable's initializer alone.
      if (ignoreLines.has(e.loc.start.line) || ignoreLines.has(e.loc.start.line - 1)) return;
      // Only a `const` declared in the function that throws it: one from an outer scope may be a
      // shared object created once (`const TIMEOUT = new Error(); ... throw TIMEOUT;`).
      const fn = [...ancestors].reverse().find((a) => FUNCTIONS.has(a.type));
      const b = scope.resolve(e.name, e.start);
      const local = b && fn && b.scopeStart >= fn.start && b.scopeEnd <= fn.end && !scope.mutable.has(b.declStart);
      if (local && constInits.has(b.declStart)) heldErrors.add(b.declStart);
      return;
    }
    // A wrapper that returns its argument: the error is what is passed in, and that is what gets identified.
    const through = passedThrough(e);
    if (through) return considerValue(through, ancestors);
    consider(e, ancestors);
  };

  /** An expression that may raise an error: record it as a site to identify, or as ambiguous. */
  const consider = (raw: Node, ancestors: Node[]) => {
    const e = unwrapTs(raw);
    // `// callsign-ignore` on the line above (or at the end of the same line) skips the location.
    if (ignoreLines.has(e.loc.start.line) || ignoreLines.has(e.loc.start.line - 1)) return;
    const c = classifyExpr(raw);
    if (c.type === "ignore") return;
    if (c.type === "ambiguous") {
      if (requests && e.type === "CallExpression" && e.arguments[0]?.type === "Identifier") {
        const ref = calleeRef(e.callee, scope, file);
        const target = ref && index.freshBranches(ref);
        if (target) {
          const starts = requests.get(target.file) ?? new Set<number>();
          for (const start of target.starts) starts.add(start);
          requests.set(target.file, starts);
        }
      }
      const text = source.slice(e.start, e.end).replace(/\s+/g, " ");
      const site: AmbiguousSite = { ...position(e), symbol: enclosingSymbol(ancestors), expression: text.length > 80 ? `${text.slice(0, 77)}...` : text, reason: c.reason };
      ambiguous.push(site);
      ambiguousStart.set(site, e.start);
      return;
    }
    const local = identifyLocal ? scope.resolve(identifyLocal, e.start) : null;
    sites.push({
      ...position(e),
      kind: c.kind,
      symbol: enclosingSymbol(ancestors),
      message: c.message,
      messagePattern: c.messagePattern,
      code: null,
      start: e.start,
      end: e.end,
      identifyUsable: identifyLocal === null || local?.runtimeIdentify === true,
      codeStart: null,
      codeEnd: null,
    });
  };

  /** identify(<expr>, "CODE"): an identified site. */
  const considerIdentified = (node: Node, ancestors: Node[]) => {
    const [inner, codeArg] = node.arguments as Node[];
    // `"APP-12345678" as const` is the literal itself; only the literal is a code to rewrite.
    const codeNode = codeArg ? unwrapTs(codeArg) : codeArg;
    const code = staticString(codeNode);
    if (!inner || inner.type === "SpreadElement" || code === null) return;
    const c = classifyExpr(inner);
    sites.push({
      ...position(node),
      kind: c.type === "site" ? c.kind : null,
      symbol: enclosingSymbol(ancestors),
      message: c.type === "site" ? c.message : null,
      messagePattern: c.type === "site" ? c.messagePattern : null,
      code,
      start: inner.start,
      end: inner.end,
      identifyUsable: true,
      codeStart: codeNode!.start,
      codeEnd: codeNode!.end,
    });
  };

  /** Source ranges whose sites and ambiguities belong to a thrown value, following held `const`s and `?:` branches. */
  const thrownRanges = (raw: Node | undefined, ranges: [number, number, number][] = [], seen = new Set<number>()): [number, number, number][] => {
    if (!raw || raw.type === "SpreadElement") return ranges;
    const e = unwrapTs(raw);
    ranges.push([e.start, e.end, e.loc.start.line]);
    const through = passedThrough(e);
    if (through) thrownRanges(through, ranges, seen);
    else if (e.type === "ConditionalExpression") {
      thrownRanges(e.consequent, ranges, seen);
      thrownRanges(e.alternate, ranges, seen);
    } else if (e.type === "Identifier") {
      const b = scope.resolve(e.name, e.start);
      if (b && heldErrors.has(b.declStart) && !seen.has(b.declStart)) {
        seen.add(b.declStart);
        thrownRanges(constInits.get(b.declStart), ranges, seen);
      }
    }
    return ranges;
  };

  /** What became of one `throw` statement: registered, unregistered, ambiguous or skipped (with why). */
  const accountForThrow = (node: Node, ancestors: Node[]): ThrowAccount => {
    const arg = node.argument as Node | undefined;
    const e = arg ? unwrapTs(arg) : null;
    const ranges = thrownRanges(arg);
    const inside = (start: number) => ranges.some(([a, b]) => start >= a && start < b);
    const mySites = sites.filter((s) => inside(s.start));
    const myAmbiguous = ambiguous.filter((a) => inside(ambiguousStart.get(a)!));
    const text = e ? source.slice(e.start, e.end).replace(/\s+/g, " ") : "";
    const base = {
      file,
      line: node.loc.start.line,
      column: node.loc.start.column + 1,
      symbol: enclosingSymbol(ancestors),
      expression: text.length > 80 ? `${text.slice(0, 77)}...` : text,
    };
    if (myAmbiguous.length) return { ...base, outcome: "ambiguous", skipKind: null, reason: myAmbiguous[0]!.reason, codes: [] };
    if (mySites.length) {
      const codes = mySites.map((s) => s.code).filter((c): c is string => c !== null);
      const outcome = codes.length === mySites.length ? "registered" : "unregistered";
      return { ...base, outcome, skipKind: null, reason: null, codes: outcome === "registered" ? codes : [] };
    }
    const skip = (skipKind: SkipKind, reason: string): ThrowAccount => ({ ...base, outcome: "skipped", skipKind, reason, codes: [] });
    // The throw itself, or a value it follows (a held `const`'s initializer), is marked // callsign-ignore.
    if (ignoreLines.has(node.loc.start.line) || ignoreLines.has(node.loc.start.line - 1) || ranges.some(([, , line]) => ignoreLines.has(line) || ignoreLines.has(line - 1))) {
      return skip("ignored", "the line is marked // callsign-ignore");
    }
    if (!e) return skip("other", "nothing is thrown");
    if (PRIMITIVE_NODES.has(e.type) || (e.type === "Identifier" && e.name === "undefined") || (e.type === "UnaryExpression" && e.operator !== "await")) {
      return skip("primitive", "a primitive value cannot carry a code; throw an Error instead");
    }
    if (e.type === "Identifier") return skip("rethrow", "rethrows an existing error (a caught error, a parameter, or a shared value)");
    return skip("other", "the thrown value is not a new error created here (a member read, await, or a call that returns an existing error)");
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
          considerIdentified(node, ancestors);
        } else if (node.arguments.length >= 1) {
          // Promise.reject(<error>), or reject(<error>) where reject is a Promise executor's parameter.
          const callee = node.callee as Node;
          const isExecutorReject =
            callee.type === "Identifier" && rejectParams.has(scope.resolve(callee.name, callee.start)?.declStart ?? -1);
          if (isPromiseReject(callee, scope) || isExecutorReject) considerValue(node.arguments[0], [...ancestors, node]);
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
        throwNodes.push({ node, ancestors: path });
        considerValue(node.argument, path);
        break;
      }
      case "NewExpression": {
        const rejectParam = executorRejectParam(node, scope);
        if (rejectParam !== null) rejectParams.add(rejectParam);
        break;
      }
    }

    ancestors.push(node);
    for (const key in node) {
      if (!Object.hasOwn(node, key)) continue;
      switch (key) {
        case "loc":
        case "start":
        case "end":
        case "type":
        case "extra":
        case "range":
        case "leadingComments":
        case "trailingComments":
        case "innerComments":
        case "tokens":
          continue;
        default:
          break;
      }
      const value = node[key];
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
          const child = value[i];
          if (child !== null && typeof child === "object" && typeof child.type === "string") visitNode(child);
        }
      } else if (value !== null && typeof value === "object" && typeof value.type === "string") {
        visitNode(value);
      }
    }
    ancestors.pop();
  };
  visitNode(program);
  // After the walk, so a variable declared below the function that throws it is known.
  // A Set visits entries added while iterating, so `const a = c ? b : new X()` with a held `b` is followed too.
  for (const decl of heldErrors) {
    const e = unwrapTs(constInits.get(decl)!);
    if (e.type === "ConditionalExpression" || e.type === "NewExpression" || e.type === "CallExpression" || e.type === "Identifier") {
      considerValue(e, declaratorAncestors.get(decl) ?? []);
    }
  }

  for (const start of fresh ?? []) {
    if (sites.some(site => site.start === start)) continue;
    const path = ancestorsAt(program, start);
    const node = path.find(n => n.type === "NewExpression" && n.start === start);
    if (node) consider(node, path);
  }

  const throws = throwNodes.map(({ node, ancestors }) => accountForThrow(node, ancestors));

  let moduleKind: FileScan["moduleKind"] = "unknown";
  // The extension decides first: a `.cts` file may hold `import type` and is still CommonJS.
  if (/\.(mjs|mts)$/.test(file)) moduleKind = "esm";
  else if (/\.(cjs|cts)$/.test(file)) moduleKind = "cjs";
  else if (hasEsmSyntax) moduleKind = "esm";
  else if (hasRequire) moduleKind = "cjs";

  for (const m of marks) {
    sites.push({
      file,
      line: m.line,
      column: m.column,
      kind: MARK_KIND,
      type: FAILURE_SITE,
      symbol: enclosingSymbol(ancestorsAt(program, m.anchor)),
      message: m.label,
      messagePattern: null,
      code: m.code,
      start: m.start,
      end: m.end,
      identifyUsable: true,
      codeStart: m.codeStart,
      codeEnd: m.codeEnd,
    });
  }

  const insertion = importInsertion(program, source);
  sites.sort((a, b) => a.start - b.start);
  ambiguous.sort((a, b) => a.line - b.line || a.column - b.column);
  return {
    file,
    source,
    sites,
    ambiguous,
    throws,
    identifyLocal,
    isNameFree: freeNameCheck(namesUsed, scope),
    importInsertAt: insertion.at,
    importInsertPrefix: insertion.prefix,
    importInsertSuffix: insertion.suffix,
    moduleKind,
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
