import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, type ParserPlugin } from "@babel/parser";
import ignore, { type Ignore } from "ignore";
import { glob } from "tinyglobby";
import { isInsideRoot, isSymlink } from "./boundary.js";
import { RUNTIME_MODULE, type LoadedConfig } from "./config.js";
import { staticString, unwrapTs, walk, type Node } from "./ast.js";
import { collectBindings, ScopeIndex } from "./scope.js";
import { calleeRef, collectFacts, ErrorIndex, SUPPORTED_CONSTRUCTORS, type FileFacts, type Resolution } from "./errors.js";
import { toPosix } from "./util.js";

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
  /** Identifier embedded in source, or null if the site is not yet identified. */
  code: string | null;
  /** Byte offsets of the error expression, e.g. `new X(...)` (for instrumentation). */
  start: number;
  end: number;
  /** For unidentified sites: whether the file's identify binding is visible (not shadowed) here. */
  identifyUsable: boolean;
  /** For identified sites: byte offsets of the code string literal (quotes included). */
  codeStart: number | null;
  codeEnd: number | null;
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
  /** Local name bound to identify() from the runtime package, if imported. */
  identifyLocal: string | null;
  /** Whether a name is neither declared nor referenced anywhere in this file. */
  isNameFree: (name: string) => boolean;
  /** Info needed to insert an import. */
  importInsertAt: number;
  importInsertPrefix: string;
  importInsertSuffix: string;
  moduleKind: "esm" | "cjs" | "unknown";
}

export interface ScanProblem {
  file: string;
  message: string;
}

export interface ScanResult {
  files: FileScan[];
  problems: ScanProblem[];
  sites: ErrorSite[];
  ambiguous: AmbiguousSite[];
  /** Error classes and factories known across the scanned files. */
  index: ErrorIndex;
}

export async function discoverFiles(loaded: LoadedConfig): Promise<string[]> {
  const files = await glob(loaded.config.include, {
    cwd: loaded.root,
    ignore: ["**/.git/**", ...loaded.exclude],
    onlyFiles: true,
    dot: false,
    expandDirectories: false,
    followSymbolicLinks: false,
  });
  // Never read or rewrite anything outside the project, or reached through a symlink
  // (a symlink can point outside the root, or alias a file that is already scanned).
  const normalized = files
    .map(toPosix)
    .filter((f) => {
      const abs = join(loaded.root, f);
      return !isSymlink(abs) && isInsideRoot(loaded.root, abs);
    });
  const filtered = loaded.config.gitignore ? await applyGitignore(loaded, normalized) : normalized;
  return filtered.sort();
}

interface IgnoreScope {
  /** Directory of the ignore file, relative to root, with trailing slash ("" for root). */
  dir: string;
  matcher: Ignore;
}

/**
 * Filter out files matched by .gitignore files (root and nested) and
 * .git/info/exclude, following git's rules: patterns are relative to the
 * directory of the file that declares them, deeper files take precedence, and
 * negations (`!pattern`) re-include files.
 */
async function applyGitignore(loaded: LoadedConfig, files: string[]): Promise<string[]> {
  const ignoreFiles = await glob(["**/.gitignore"], {
    cwd: loaded.root,
    ignore: ["**/.git/**", "**/node_modules/**"],
    dot: true,
    onlyFiles: true,
    expandDirectories: false,
    followSymbolicLinks: false,
  });
  const scopes: IgnoreScope[] = [];
  const excludeFile = join(loaded.root, ".git/info/exclude");
  if (existsSync(excludeFile)) {
    scopes.push({ dir: "", matcher: ignore().add(readFileSync(excludeFile, "utf8")) });
  }
  for (const f of ignoreFiles.map(toPosix)) {
    const dir = f.slice(0, f.length - ".gitignore".length);
    try {
      scopes.push({ dir, matcher: ignore().add(readFileSync(join(loaded.root, f), "utf8")) });
    } catch {
      // Unreadable ignore file: fall back to not ignoring by it.
    }
  }
  scopes.sort((a, b) => a.dir.split("/").length - b.dir.split("/").length || a.dir.localeCompare(b.dir));
  if (scopes.length === 0) return files;

  return files.filter((file) => {
    let ignored = false;
    for (const scope of scopes) {
      if (!file.startsWith(scope.dir)) continue;
      const result = scope.matcher.test(file.slice(scope.dir.length));
      if (result.ignored) ignored = true;
      else if (result.unignored) ignored = false;
    }
    return !ignored;
  });
}

export async function scanProject(loaded: LoadedConfig): Promise<ScanResult> {
  const fileNames = await discoverFiles(loaded);
  const parsed: ParsedFile[] = [];
  const problems: ScanProblem[] = [];
  for (const file of fileNames) {
    let source: string;
    try {
      source = readFileSync(join(loaded.root, file), "utf8");
    } catch (err) {
      problems.push({ file, message: `Unreadable file: ${(err as Error).message}` });
      continue;
    }
    try {
      parsed.push(parseFile(file, source));
    } catch (err) {
      problems.push({ file, message: `Parse error: ${(err as Error).message}` });
    }
  }
  const index = new ErrorIndex(new Map(parsed.map((p) => [p.file, p.facts])));
  const files = parsed.map((p) => classify(p, index));
  return { files, problems, sites: files.flatMap((f) => f.sites), ambiguous: files.flatMap((f) => f.ambiguous), index };
}

function pluginsFor(file: string): ParserPlugin[] {
  if (/\.(ts|mts|cts)$/.test(file)) return ["typescript"];
  if (/\.tsx$/.test(file)) return ["typescript", "jsx"];
  return ["jsx"];
}

function keyName(key: Node | undefined): string | null {
  if (!key) return null;
  if (key.type === "Identifier" || key.type === "PrivateName") {
    return key.type === "PrivateName" ? `#${key.id?.name ?? key.name}` : key.name;
  }
  return staticString(key);
}

/** Best-effort name of the function/method enclosing the node. */
function enclosingSymbol(ancestors: Node[]): string | null {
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

interface ParsedFile {
  file: string;
  source: string;
  program: Node;
  scope: ScopeIndex;
  identifyLocal: string | null;
  /** Whether a callee is the runtime's identify(), as imported in this file. */
  isRuntimeIdentify: (callee: Node | undefined) => boolean;
  facts: FileFacts;
}

function parseFile(file: string, source: string): ParsedFile {
  const ast = parse(source, {
    sourceType: "unambiguous",
    plugins: pluginsFor(file),
    errorRecovery: false,
  }) as unknown as { program: Node };
  const program = ast.program;
  const scope = new ScopeIndex(collectBindings(program, RUNTIME_MODULE));
  const isRuntimeIdentify = (callee: Node | undefined) =>
    callee?.type === "Identifier" && scope.resolve(callee.name, callee.start)?.runtimeIdentify === true;
  return {
    file,
    source,
    program,
    scope,
    identifyLocal: collectTopLevelIdentify(program, scope),
    isRuntimeIdentify,
    facts: collectFacts(program, scope, file, isRuntimeIdentify),
  };
}

/**
 * Scan one file. Pass the project's `index` so error classes and factories
 * imported from other scanned files are recognized; without it, only
 * declarations in this file are known.
 */
export function scanSource(file: string, source: string, index?: ErrorIndex): FileScan {
  const parsed = parseFile(file, source);
  const own = index ? index.with(parsed.facts) : new ErrorIndex(new Map([[file, parsed.facts]]));
  return classify(parsed, own);
}

type Classified =
  | { type: "site"; kind: string | null; message: string | null }
  | { type: "ambiguous"; reason: string }
  | { type: "ignore" };

function fromResolution(res: Resolution, message: string | null): Classified {
  if (res.ok) return { type: "site", kind: res.kind, message };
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
 * Where an import/require would go: after the last top-level import,
 * otherwise after directives ("use client", "use strict"), otherwise before
 * the first statement (after any leading comments/shebang).
 */
function importInsertion(program: Node, source: string): { at: number; prefix: string; suffix: string } {
  const body = program.body as Node[];
  const directives = (program.directives ?? []) as Node[];
  const lastImport = [...body].reverse().find((s) => s.type === "ImportDeclaration");
  if (lastImport) return { at: lastImport.end, prefix: "\n", suffix: "" };
  if (directives.length > 0) return { at: directives[directives.length - 1]!.end, prefix: "\n", suffix: "" };
  if (body.length > 0) return { at: body[0]!.start, prefix: "", suffix: "\n\n" };
  return { at: source.length, prefix: "\n", suffix: "" };
}

function classify(parsed: ParsedFile, index: ErrorIndex): FileScan {
  const { file, source, program, scope, identifyLocal, isRuntimeIdentify } = parsed;

  /** Does this expression create a new error object? */
  const classifyExpr = (raw: Node | undefined): Classified => {
    if (!raw || raw.type === "SpreadElement") return { type: "ignore" };
    const e = unwrapTs(raw);
    if (e.type === "NewExpression") {
      const ref = calleeRef(e.callee, scope, file);
      if (!ref) return { type: "ambiguous", reason: "the constructor is not a name or a property of a name" };
      return fromResolution(index.constructs(ref), staticString(e.arguments[0]));
    }
    if (e.type === "CallExpression") {
      if (isRuntimeIdentify(e.callee)) return { type: "ignore" };
      const ref = calleeRef(e.callee, scope, file);
      if (!ref) return { type: "ambiguous", reason: "the function is not a name or a property of a name" };
      const message =
        e.callee.type === "Identifier" && ref.t === "global" && SUPPORTED_CONSTRUCTORS.has(e.callee.name)
          ? staticString(e.arguments[0])
          : null;
      return fromResolution(index.creates(ref), message);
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
  const namesUsed = new Set<string>();

  const position = (node: Node) => ({ file, line: node.loc.start.line, column: node.loc.start.column + 1 });

  /** An expression that may raise an error: record it as a site to identify, or as ambiguous. */
  const consider = (raw: Node, ancestors: Node[]) => {
    const c = classifyExpr(raw);
    if (c.type === "ignore") return;
    const e = unwrapTs(raw);
    if (c.type === "ambiguous") {
      const text = source.slice(e.start, e.end).replace(/\s+/g, " ");
      ambiguous.push({ ...position(e), symbol: enclosingSymbol(ancestors), expression: text.length > 80 ? `${text.slice(0, 77)}...` : text, reason: c.reason });
      return;
    }
    const local = identifyLocal ? scope.resolve(identifyLocal, e.start) : null;
    sites.push({
      ...position(e),
      kind: c.kind,
      symbol: enclosingSymbol(ancestors),
      message: c.message,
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
    const code = staticString(codeArg);
    if (!inner || inner.type === "SpreadElement" || code === null) return;
    const c = classifyExpr(inner);
    sites.push({
      ...position(node),
      kind: c.type === "site" ? c.kind : null,
      symbol: enclosingSymbol(ancestors),
      message: c.type === "site" ? c.message : null,
      code,
      start: inner.start,
      end: inner.end,
      identifyUsable: true,
      codeStart: codeArg!.start,
      codeEnd: codeArg!.end,
    });
  };

  walk(program, [], (node, ancestors) => {
    if (node.type === "Identifier") namesUsed.add(node.name);
    // Only the global CommonJS `require` counts; a local binding (e.g. from createRequire) does not.
    if (node.type === "CallExpression" && isGlobal(node.callee, "require", scope)) hasRequire = true;
    if (node.type === "MetaProperty" && node.meta?.name === "import") hasEsmSyntax = true;

    if (node.type === "CallExpression" && isRuntimeIdentify(node.callee)) {
      considerIdentified(node, ancestors);
      return;
    }
    if (node.type === "ThrowStatement") {
      consider(node.argument, [...ancestors, node]);
      return;
    }
    const rejectParam = executorRejectParam(node, scope);
    if (rejectParam !== null) rejectParams.add(rejectParam);
    if (node.type === "NewExpression") return;

    // Promise.reject(<error>), or reject(<error>) where reject is a Promise executor's parameter.
    if (node.type === "CallExpression" && node.arguments.length >= 1) {
      const callee = node.callee as Node;
      const isExecutorReject =
        callee.type === "Identifier" && rejectParams.has(scope.resolve(callee.name, callee.start)?.declStart ?? -1);
      if (isPromiseReject(callee, scope) || isExecutorReject) consider(node.arguments[0], [...ancestors, node]);
    }
  });

  let moduleKind: FileScan["moduleKind"] = "unknown";
  if (/\.(mjs|mts)$/.test(file) || hasEsmSyntax) moduleKind = "esm";
  else if (/\.(cjs|cts)$/.test(file) || hasRequire) moduleKind = "cjs";

  const insertion = importInsertion(program, source);
  sites.sort((a, b) => a.start - b.start);
  ambiguous.sort((a, b) => a.line - b.line || a.column - b.column);
  return {
    file,
    source,
    sites,
    ambiguous,
    identifyLocal,
    isNameFree: (name: string) => !namesUsed.has(name) && !scope.declares(name),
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
