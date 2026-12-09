/**
 * Minimal structural typing and traversal helpers over Babel's AST (avoids a
 * @babel/types dependency).
 */

export type Node = {
  type: string;
  start: number;
  end: number;
  loc: { start: { line: number; column: number } };
  // Babel nodes have many shapes; fields are read structurally after checking `type`.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
} & Record<string, any>;

const SKIP_KEYS = new Set(["loc", "extra", "leadingComments", "trailingComments", "innerComments", "tokens"]);

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && typeof (value as Node).type === "string";
}

/** Call `fn` for each direct child node of `node`, in source-key order. */
export function forEachChild(node: Node, fn: (child: Node) => void): void {
  for (const key of Object.keys(node)) {
    if (SKIP_KEYS.has(key)) continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const child of value) if (isNode(child)) fn(child);
    } else if (isNode(value)) {
      fn(value);
    }
  }
}

/** Depth-first, pre-order walk. `ancestors` is the path from the root to the node's parent. */
export function walk(node: Node, ancestors: Node[], visit: (node: Node, ancestors: Node[]) => void): void {
  visit(node, ancestors);
  ancestors.push(node);
  forEachChild(node, (child) => walk(child, ancestors, visit));
  ancestors.pop();
}

/** The value of a string literal or a template literal without substitutions. */
export function staticString(node: Node | null | undefined): string | null {
  if (!node) return null;
  if (node.type === "StringLiteral") return node.value as string;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return (node.quasis[0]?.value?.cooked as string | undefined) ?? null;
  }
  return null;
}

/**
 * The fixed text of a template literal with substitutions, with each `${...}` shown as `${…}`:
 * `Order ${id} not found` becomes "Order ${…} not found". Nothing is evaluated, so the text
 * is exact and deterministic. Null for anything else, or when there is no fixed text at all.
 */
export function messagePattern(node: Node | null | undefined): string | null {
  if (!node || node.type !== "TemplateLiteral" || node.expressions.length === 0) return null;
  const quasis = node.quasis as Node[];
  if (quasis.every((q) => q.value?.cooked === "")) return null;
  const text = quasis.map((q, i) => `${(q.value?.cooked as string | null | undefined) ?? (q.value?.raw as string)}${i < node.expressions.length ? "${…}" : ""}`).join("");
  return text.length > 200 ? `${text.slice(0, 197)}...` : text;
}

/** Strip TypeScript-only wrappers that do not change the runtime value. */
export function unwrapTs(node: Node): Node {
  let n = node;
  while (
    n &&
    (n.type === "TSAsExpression" ||
      n.type === "TSSatisfiesExpression" ||
      n.type === "TSNonNullExpression" ||
      n.type === "TSTypeAssertion" ||
      n.type === "ParenthesizedExpression")
  ) {
    n = n.expression;
  }
  return n;
}

/**
 * The identifiers bound or written by a pattern: a declaration (`const { a, b: [c] } = ...`,
 * parameters) or an assignment target (`x = ...`, `[x, y] = ...`, `x++`, `for (x of ...)`).
 */
export function patternNames(pattern: Node | null | undefined, out: Node[] = []): Node[] {
  if (!pattern) return out;
  const p = unwrapTs(pattern);
  switch (p.type) {
    case "Identifier":
      out.push(p);
      break;
    case "ObjectPattern":
      for (const prop of p.properties as Node[]) patternNames(prop.type === "RestElement" ? prop.argument : prop.value, out);
      break;
    case "ArrayPattern":
      for (const el of p.elements as (Node | null)[]) patternNames(el, out);
      break;
    case "AssignmentPattern":
      patternNames(p.left, out);
      break;
    case "RestElement":
      patternNames(p.argument, out);
      break;
    case "TSParameterProperty":
      patternNames(p.parameter, out);
      break;
  }
  return out;
}
