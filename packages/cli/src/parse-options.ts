import { parse, type ParserPlugin } from "@babel/parser";
import { staticString, type Node } from "./ast.js";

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
const RECOVERABLE = new Set([
  "UnsupportedParameterDecorator",
  "VarRedeclaration",
  "DecoratorAbstractMethod",
]);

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
