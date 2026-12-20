import type { ParserPlugin } from "@babel/parser";
import { staticString, type Node } from "./ast.js";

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
