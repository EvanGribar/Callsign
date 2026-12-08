/**
 * Minimal lexical scope analysis over a Babel AST.
 *
 * Callsign only needs to answer one question safely: "at this position, does
 * the name X refer to a local declaration, and if so, which one?" That is
 * enough to avoid misreading a shadowed `Error` as the built-in, or a local
 * `identify` as the runtime helper.
 *
 * The analysis is deliberately conservative: when a construct is not
 * understood, it should cause a site to be skipped, never rewritten unsafely.
 */

// Minimal structural typing over Babel's AST (avoids a @babel/types dependency).
export type Node = {
  type: string;
  start: number;
  end: number;
  loc: { start: { line: number; column: number } };
} & Record<string, any>;

export function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && typeof (value as Node).type === "string";
}

export interface Binding {
  name: string;
  /** Source range in which the binding is visible. */
  scopeStart: number;
  scopeEnd: number;
  /** Position of the declaring identifier (unique per binding). */
  declStart: number;
  /** True when this binding is `identify` imported/required from the runtime package. */
  runtimeIdentify: boolean;
  /**
   * For bindings created by an import (or a destructured `require` of a string),
   * the module specifier and the imported name ("default" and "*" for default
   * and namespace imports).
   */
  import?: { source: string; imported: string };
}

const FUNCTION_LIKE = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
  "StaticBlock",
  "Program",
  "TSModuleBlock",
]);

const BLOCK_LIKE = new Set([
  ...FUNCTION_LIKE,
  "BlockStatement",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "SwitchStatement",
]);

const SKIP_KEYS = new Set(["loc", "extra", "leadingComments", "trailingComments", "innerComments", "tokens"]);

export function walk(node: Node, ancestors: Node[], visit: (node: Node, ancestors: Node[]) => void): void {
  visit(node, ancestors);
  ancestors.push(node);
  for (const key of Object.keys(node)) {
    if (SKIP_KEYS.has(key)) continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const child of value) if (isNode(child)) walk(child, ancestors, visit);
    } else if (isNode(value)) {
      walk(value, ancestors, visit);
    }
  }
  ancestors.pop();
}

function nearest(ancestors: Node[], types: Set<string>): Node {
  for (let i = ancestors.length - 1; i >= 0; i--) if (types.has(ancestors[i]!.type)) return ancestors[i]!;
  return ancestors[0]!;
}

/** Collect the binding identifiers declared by a pattern. */
function patternNames(pattern: Node | null | undefined, out: Node[] = []): Node[] {
  if (!pattern) return out;
  switch (pattern.type) {
    case "Identifier":
      out.push(pattern);
      break;
    case "ObjectPattern":
      for (const p of pattern.properties as Node[]) {
        patternNames(p.type === "RestElement" ? p.argument : p.value, out);
      }
      break;
    case "ArrayPattern":
      for (const el of pattern.elements as (Node | null)[]) patternNames(el, out);
      break;
    case "AssignmentPattern":
      patternNames(pattern.left, out);
      break;
    case "RestElement":
      patternNames(pattern.argument, out);
      break;
    case "TSParameterProperty":
      patternNames(pattern.parameter, out);
      break;
  }
  return out;
}

function staticString(node: Node | undefined): string | null {
  if (!node) return null;
  if (node.type === "StringLiteral") return node.value as string;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return (node.quasis[0]?.value?.cooked as string | undefined) ?? null;
  }
  return null;
}

export function collectBindings(program: Node, runtimeModule: string): Binding[] {
  const bindings: Binding[] = [];
  /** Bindings from a destructured `require(...)`, with the position of that `require` reference. */
  const fromRequire: { binding: Binding; requireAt: number }[] = [];
  const add = (id: Node, scope: Node, runtimeIdentify = false, from?: { source: string; imported: string }) => {
    const b: Binding = { name: id.name, scopeStart: scope.start, scopeEnd: scope.end, declStart: id.start, runtimeIdentify };
    if (from) b.import = from;
    bindings.push(b);
  };

  walk(program, [], (node, ancestors) => {
    switch (node.type) {
      case "ImportDeclaration": {
        if (node.importKind === "type" || node.importKind === "typeof") break;
        const fromRuntime = node.source?.value === runtimeModule;
        for (const spec of node.specifiers as Node[]) {
          if (spec.importKind === "type" || spec.importKind === "typeof") continue;
          const imported =
            spec.type === "ImportSpecifier"
              ? ((spec.imported.name ?? spec.imported.value) as string)
              : spec.type === "ImportDefaultSpecifier"
                ? "default"
                : "*";
          add(spec.local, program, fromRuntime && imported === "identify", { source: node.source.value, imported });
        }
        break;
      }
      case "VariableDeclaration": {
        const scope = node.kind === "var" ? nearest(ancestors, FUNCTION_LIKE) : nearest(ancestors, BLOCK_LIKE);
        for (const decl of node.declarations as Node[]) {
          const init = decl.init as Node | null;
          const required =
            init?.type === "CallExpression" &&
            init.callee?.type === "Identifier" &&
            init.callee.name === "require" &&
            init.arguments.length === 1
              ? staticString(init.arguments[0])
              : null;
          const requiresRuntime = required === runtimeModule;
          if (required !== null && decl.id.type === "ObjectPattern") {
            for (const prop of decl.id.properties as Node[]) {
              if (prop.type === "RestElement") {
                for (const id of patternNames(prop.argument)) add(id, scope);
                continue;
              }
              const key = prop.computed ? null : prop.key?.type === "Identifier" ? prop.key.name : staticString(prop.key);
              if (prop.value.type === "Identifier" && key !== null) {
                add(prop.value, scope, requiresRuntime && key === "identify", { source: required, imported: key });
                fromRequire.push({ binding: bindings[bindings.length - 1]!, requireAt: init!.callee.start });
              } else {
                for (const id of patternNames(prop.value)) add(id, scope);
              }
            }
          } else {
            for (const id of patternNames(decl.id)) add(id, scope);
          }
        }
        break;
      }
      case "FunctionDeclaration":
      case "ClassDeclaration":
      case "TSEnumDeclaration":
      case "TSImportEqualsDeclaration":
        if (node.id?.type === "Identifier") {
          add(node.id, nearest(ancestors.slice(0, ancestors.length), BLOCK_LIKE));
          if (node.type === "ClassDeclaration") add(node.id, node);
        }
        if (node.type === "FunctionDeclaration") for (const p of node.params as Node[]) for (const id of patternNames(p)) add(id, node);
        break;
      case "TSModuleDeclaration":
        if (node.id?.type === "Identifier" && !node.declare) add(node.id, nearest(ancestors, BLOCK_LIKE));
        break;
      case "FunctionExpression":
      case "ClassExpression":
        if (node.id?.type === "Identifier") add(node.id, node);
        if (node.type === "FunctionExpression") for (const p of node.params as Node[]) for (const id of patternNames(p)) add(id, node);
        break;
      case "ArrowFunctionExpression":
      case "ObjectMethod":
      case "ClassMethod":
      case "ClassPrivateMethod":
        for (const p of node.params as Node[]) for (const id of patternNames(p)) add(id, node);
        break;
      case "CatchClause":
        for (const id of patternNames(node.param)) add(id, node);
        break;
    }
  });
  // A destructured require() is a module import only when `require` is the CommonJS global,
  // not a local function (createRequire results keep their v0.1 handling for identify()).
  const index = new ScopeIndex(bindings);
  for (const { binding, requireAt } of fromRequire) {
    if (index.resolve("require", requireAt) !== null) delete binding.import;
  }
  return bindings;
}

export class ScopeIndex {
  private readonly byName = new Map<string, Binding[]>();
  /** Declarations whose value may change: assigned to or declared more than once (filled by collectFacts). */
  readonly mutable = new Set<number>();
  /** Declarations whose properties are written to (filled by collectFacts). */
  readonly memberWritten = new Set<number>();

  constructor(bindings: Binding[]) {
    for (const b of bindings) {
      const list = this.byName.get(b.name) ?? [];
      list.push(b);
      this.byName.set(b.name, list);
    }
  }

  /** The innermost declaration of `name` visible at `pos`, or null if it refers to a global. */
  resolve(name: string, pos: number): Binding | null {
    let best: Binding | null = null;
    for (const b of this.byName.get(name) ?? []) {
      if (pos < b.scopeStart || pos >= b.scopeEnd) continue;
      if (!best || b.scopeEnd - b.scopeStart < best.scopeEnd - best.scopeStart) best = b;
    }
    return best;
  }

  /** Declarations that share a name and a scope with another declaration (e.g. `function f` twice, or `var f` and `function f`). */
  redeclared(): Set<number> {
    const out = new Set<number>();
    for (const list of this.byName.values()) {
      for (const a of list) {
        for (const b of list) {
          if (a.declStart !== b.declStart && a.scopeStart === b.scopeStart && a.scopeEnd === b.scopeEnd) out.add(a.declStart);
        }
      }
    }
    return out;
  }

  /** Whether `name` is declared anywhere in the file. */
  declares(name: string): boolean {
    return this.byName.has(name);
  }
}
