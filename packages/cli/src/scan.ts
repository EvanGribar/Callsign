import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, type ParserPlugin } from "@babel/parser";
import { glob } from "tinyglobby";
import { RUNTIME_MODULE, type LoadedConfig } from "./config.js";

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
}

export interface FileScan {
  file: string;
  source: string;
  sites: ErrorSite[];
  /** Local name bound to identify() from the runtime package, if imported. */
  identifyLocal: string | null;
  /** Whether the bare name `identify` is otherwise used in this file. */
  identifyNameTaken: boolean;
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
    ignore: loaded.exclude,
    onlyFiles: true,
    dot: false,
    expandDirectories: false,
  });
  return files.map((f) => f.split("\\").join("/")).sort();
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

// Minimal structural typing over Babel's AST to avoid a @babel/types dependency.
type Node = { type: string; start: number; end: number; loc: { start: { line: number; column: number } } } & Record<
  string,
  any
>;

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && typeof (value as Node).type === "string";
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

function walk(node: Node, ancestors: Node[], visit: (node: Node, ancestors: Node[]) => void): void {
  visit(node, ancestors);
  ancestors.push(node);
  for (const key of Object.keys(node)) {
    if (key === "loc" || key === "extra" || key === "leadingComments" || key === "trailingComments" || key === "innerComments") {
      continue;
    }
    const value = node[key];
    if (Array.isArray(value)) {
      for (const child of value) if (isNode(child)) walk(child, ancestors, visit);
    } else if (isNode(value)) {
      walk(value, ancestors, visit);
    }
  }
  ancestors.pop();
}

export function scanSource(file: string, source: string): FileScan {
  const ast = parse(source, {
    sourceType: "unambiguous",
    plugins: pluginsFor(file),
    errorRecovery: false,
  }) as unknown as { program: Node };
  const program = ast.program;

  // 1. Find how identify() is bound in this file (import or require of the runtime).
  let identifyLocal: string | null = null;
  let hasEsmSyntax = false;
  let hasRequire = false;
  for (const stmt of program.body as Node[]) {
    if (stmt.type === "ImportDeclaration" || stmt.type.startsWith("Export")) hasEsmSyntax = true;
    if (stmt.type === "ImportDeclaration" && stmt.source.value === RUNTIME_MODULE && stmt.importKind !== "type") {
      for (const spec of stmt.specifiers as Node[]) {
        if (
          spec.type === "ImportSpecifier" &&
          spec.importKind !== "type" &&
          (spec.imported.name ?? spec.imported.value) === "identify"
        ) {
          identifyLocal = spec.local.name;
        }
      }
    }
    if (stmt.type === "VariableDeclaration") {
      for (const decl of stmt.declarations as Node[]) {
        const init = decl.init as Node | null;
        if (init?.type === "CallExpression" && init.callee?.type === "Identifier" && init.callee.name === "require") {
          hasRequire = true;
          if (staticString(init.arguments[0]) === RUNTIME_MODULE && decl.id.type === "ObjectPattern") {
            for (const prop of decl.id.properties as Node[]) {
              if (prop.type === "ObjectProperty" && keyName(prop.key) === "identify" && prop.value.type === "Identifier") {
                identifyLocal = prop.value.name;
              }
            }
          }
        }
      }
    }
  }

  // 2. Walk the tree for error sites.
  const sites: ErrorSite[] = [];
  let identifyNameTaken = false;
  walk(program, [], (node, ancestors) => {
    if (node.type === "Identifier" && node.name === "identify" && identifyLocal !== "identify") {
      identifyNameTaken = true;
    }
    if (node.type === "CallExpression" && hasRequire === false && node.callee?.type === "Identifier" && node.callee.name === "require") {
      hasRequire = true;
    }

    // throw identify(<expr>, "CODE")
    if (
      identifyLocal &&
      node.type === "CallExpression" &&
      node.callee?.type === "Identifier" &&
      node.callee.name === identifyLocal
    ) {
      const [inner, codeArg] = node.arguments as Node[];
      const code = staticString(codeArg);
      if (inner && code !== null) {
        const isCtor = inner.type === "NewExpression" && inner.callee?.type === "Identifier";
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
        });
      }
      return;
    }

    // throw new Error(...)
    if (node.type === "ThrowStatement") {
      const arg = node.argument as Node;
      if (
        arg?.type === "NewExpression" &&
        arg.callee?.type === "Identifier" &&
        SUPPORTED_CONSTRUCTORS.has(arg.callee.name)
      ) {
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
    importInsertSuffix = "\n";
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
    identifyNameTaken,
    importInsertAt,
    importInsertPrefix,
    importInsertSuffix,
    moduleKind,
  };
}
