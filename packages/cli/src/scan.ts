import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, type ParserPlugin } from "@babel/parser";
import ignore, { type Ignore } from "ignore";
import { glob } from "tinyglobby";
import { isInsideRoot, isSymlink } from "./boundary.js";
import { RUNTIME_MODULE, type LoadedConfig } from "./config.js";
import { collectBindings, ScopeIndex, walk, type Node } from "./scope.js";

/** Built-in constructors recognized in `throw new X(...)`. */
export const SUPPORTED_CONSTRUCTORS = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "EvalError",
  "URIError",
]);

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
  /** Byte offsets of the `new X(...)` expression (for instrumentation). */
  start: number;
  end: number;
  /** For unidentified sites: whether the file's identify binding is visible (not shadowed) here. */
  identifyUsable: boolean;
}

export interface FileScan {
  file: string;
  source: string;
  sites: ErrorSite[];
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
    .map((f) => f.split("\\").join("/"))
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
  for (const f of ignoreFiles.map((x) => x.split("\\").join("/"))) {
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
  const files: FileScan[] = [];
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
      files.push(scanSource(file, source));
    } catch (err) {
      problems.push({ file, message: `Parse error: ${(err as Error).message}` });
    }
  }
  return { files, problems, sites: files.flatMap((f) => f.sites) };
}

function pluginsFor(file: string): ParserPlugin[] {
  if (/\.(ts|mts|cts)$/.test(file)) return ["typescript"];
  if (/\.tsx$/.test(file)) return ["typescript", "jsx"];
  return ["jsx"];
}

function staticString(node: Node | undefined): string | null {
  if (!node) return null;
  if (node.type === "StringLiteral") return node.value as string;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return (node.quasis[0]?.value?.cooked as string | undefined) ?? null;
  }
  return null;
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
        if (node.id) return node.id.name;
        if (parent?.type === "VariableDeclarator" && parent.id?.type === "Identifier") return parent.id.name;
        if ((parent?.type === "ObjectProperty" || parent?.type === "ClassProperty") && parent.value === node) {
          return keyName(parent.key);
        }
        if (parent?.type === "AssignmentExpression" && parent.left?.type === "MemberExpression") {
          return keyName(parent.left.property);
        }
        if (parent?.type === "ExportDefaultDeclaration") return "default";
        break;
      }
    }
  }
  return null;
}

export function scanSource(file: string, source: string): FileScan {
  const ast = parse(source, {
    sourceType: "unambiguous",
    plugins: pluginsFor(file),
    errorRecovery: false,
  }) as unknown as { program: Node };
  const program = ast.program;

  // 1. Bindings: which names are declared where (including runtime identify imports).
  const scope = new ScopeIndex(collectBindings(program, RUNTIME_MODULE));
  const runtimeTop = collectTopLevelIdentify(program, scope);
  const identifyLocal = runtimeTop;

  // ES module signals: import/export declarations, import.meta, or top-level await
  // (Babel's "unambiguous" mode reports these as sourceType "module").
  let hasEsmSyntax = program.sourceType === "module";

  // 2. Walk the tree for error sites, resolving names through scope.
  const sites: ErrorSite[] = [];
  const namesUsed = new Set<string>();
  let hasRequire = false;
  walk(program, [], (node, ancestors) => {
    if (node.type === "Identifier") namesUsed.add(node.name);
    // Only the global CommonJS `require` counts; a local binding (e.g. from createRequire) does not.
    if (
      node.type === "CallExpression" &&
      node.callee?.type === "Identifier" &&
      node.callee.name === "require" &&
      scope.resolve("require", node.callee.start) === null
    ) {
      hasRequire = true;
    }
    if (node.type === "MetaProperty" && node.meta?.name === "import") hasEsmSyntax = true;

    // identify(<expr>, "CODE"), where identify resolves to the runtime binding.
    if (node.type === "CallExpression" && node.callee?.type === "Identifier") {
      const binding = scope.resolve(node.callee.name, node.callee.start);
      if (binding?.runtimeIdentify) {
        const [inner, codeArg] = node.arguments as Node[];
        const code = staticString(codeArg);
        if (inner && inner.type !== "SpreadElement" && code !== null) {
          const isCtor =
            inner.type === "NewExpression" &&
            inner.callee?.type === "Identifier" &&
            scope.resolve(inner.callee.name, inner.callee.start) === null;
          sites.push({
            file,
            line: node.loc.start.line,
            column: node.loc.start.column + 1,
            kind: isCtor ? (inner.callee.name as string) : null,
            symbol: enclosingSymbol(ancestors),
            message: isCtor ? staticString(inner.arguments[0]) : null,
            code,
            start: inner.start,
            end: inner.end,
            identifyUsable: true,
          });
          return;
        }
      }
    }

    // throw new Error(...), where Error is the global built-in (not shadowed).
    if (node.type === "ThrowStatement") {
      const arg = node.argument as Node;
      if (
        arg?.type === "NewExpression" &&
        arg.callee?.type === "Identifier" &&
        SUPPORTED_CONSTRUCTORS.has(arg.callee.name) &&
        scope.resolve(arg.callee.name, arg.callee.start) === null
      ) {
        const local = identifyLocal ? scope.resolve(identifyLocal, arg.start) : null;
        sites.push({
          file,
          line: arg.loc.start.line,
          column: arg.loc.start.column + 1,
          kind: arg.callee.name,
          symbol: enclosingSymbol([...ancestors, node]),
          message: staticString(arg.arguments[0]),
          code: null,
          start: arg.start,
          end: arg.end,
          identifyUsable: identifyLocal === null || local?.runtimeIdentify === true,
        });
      }
    }
  });

  // 3. Where an import/require would go: after the last top-level import,
  //    otherwise after directives ("use client", "use strict"), otherwise
  //    before the first statement (after any leading comments/shebang).
  const body = program.body as Node[];
  const directives = (program.directives ?? []) as Node[];
  const lastImport = [...body].reverse().find((s) => s.type === "ImportDeclaration");
  let importInsertAt: number;
  let importInsertPrefix = "";
  let importInsertSuffix = "";
  if (lastImport) {
    importInsertAt = lastImport.end;
    importInsertPrefix = "\n";
  } else if (directives.length > 0) {
    importInsertAt = directives[directives.length - 1]!.end;
    importInsertPrefix = "\n";
  } else if (body.length > 0) {
    importInsertAt = body[0]!.start;
    importInsertSuffix = "\n\n";
  } else {
    importInsertAt = source.length;
    importInsertPrefix = "\n";
  }

  let moduleKind: FileScan["moduleKind"] = "unknown";
  if (/\.(mjs|mts)$/.test(file) || hasEsmSyntax) moduleKind = "esm";
  else if (/\.(cjs|cts)$/.test(file) || hasRequire) moduleKind = "cjs";

  sites.sort((a, b) => a.start - b.start);
  return {
    file,
    source,
    sites,
    identifyLocal,
    isNameFree: (name: string) => !namesUsed.has(name) && !scope.declares(name),
    importInsertAt,
    importInsertPrefix,
    importInsertSuffix,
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
