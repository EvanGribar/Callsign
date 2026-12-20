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

import { patternNames, staticString, unwrapTs, type Node } from "./ast.js";
import { groupBy } from "./util.js";

export interface Binding {
  name: string;
  /** Source range in which the binding is visible. */
  scopeStart: number;
  scopeEnd: number;
  /** Position of the declaring identifier (unique per binding). */
  declStart: number;
  /** True when this binding is `identify` imported/required from the runtime package. */
  runtimeIdentify: boolean;
  /** A directly invoked arrow with an omitted or explicit constructor argument. */
  immediateValue?: Node;
  /**
   * For bindings created by an import (or a destructured `require` of a string),
   * the module specifier and the imported name ("default" and "*" for default
   * and namespace imports).
   */
  import?: Import;
  /** For `const { a } = obj` (obj a plain name): the object and the property read. */
  property?: { object: Node; key: string };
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

function nearest(ancestors: Node[], types: Set<string>): Node {
  for (let i = ancestors.length - 1; i >= 0; i--) if (types.has(ancestors[i]!.type)) return ancestors[i]!;
  return ancestors[0]!;
}

/** `omit`: for `const { a, ...rest } = require("x")`, the names `rest` does not have. */
type Import = { source: string; imported: string; omit?: string[] };

/** The module a `require("...")` call with one static string argument loads, or null. */
function requiredModule(raw: Node | null | undefined): string | null {
  const init = raw ? unwrapTs(raw) : raw;
  return init?.type === "CallExpression" &&
    init.callee?.type === "Identifier" &&
    init.callee.name === "require" &&
    init.arguments.length === 1
    ? staticString(init.arguments[0])
    : null;
}

/** The name an import specifier imports: "default" and "*" for default and namespace imports. */
function importedName(spec: Node): string {
  if (spec.type === "ImportSpecifier") return (spec.imported.name ?? spec.imported.value) as string;
  return spec.type === "ImportDefaultSpecifier" ? "default" : "*";
}

/**
 * The module identify() comes from: the core runtime, or its Next.js entry, whose `identify` is the
 * same function plus a digest. Moving an import between the two never changes a code.
 */
export function isRuntimeSource(source: unknown, runtimeModule: string): boolean {
  return source === runtimeModule || source === `${runtimeModule}/next`;
}

export function collectBindings(program: Node, runtimeModule: string): Binding[] {
  const bindings: Binding[] = [];
  /** Bindings from a destructured `require(...)`, with the position of that `require` reference. */
  const fromRequire: { binding: Binding; requireAt: number }[] = [];
  const add = (id: Node, scope: Node, runtimeIdentify = false, from?: Import): Binding => {
    const b: Binding = {
      name: id.name,
      scopeStart: scope.start,
      scopeEnd: scope.end,
      declStart: id.start,
      runtimeIdentify,
    };
    if (from) b.import = from;
    bindings.push(b);
    return b;
  };
  const addParams = (fn: Node) => {
    const call = ancestors.at(-1);
    const immediate =
      fn.type === "ArrowFunctionExpression" &&
      call?.type === "CallExpression" &&
      call.callee === fn &&
      !(call.arguments as Node[]).some((arg) => arg.type === "SpreadElement");
    for (const [i, p] of (fn.params as Node[]).entries()) {
      for (const id of patternNames(p)) {
        const binding = add(id, fn);
        if (!immediate) continue;
        const value = call.arguments[i] ?? (p.type === "AssignmentPattern" ? p.right : undefined);
        if ((p === id || (p.left === id && i >= call.arguments.length)) && value?.type === "Identifier") {
          binding.immediateValue = value;
        }
      }
    }
  };

  const addImport = (node: Node) => {
    if (node.importKind === "type" || node.importKind === "typeof") return;
    const fromRuntime = isRuntimeSource(node.source?.value, runtimeModule);
    for (const spec of node.specifiers as Node[]) {
      if (spec.importKind === "type" || spec.importKind === "typeof") continue;
      const imported = importedName(spec);
      add(spec.local, program, fromRuntime && imported === "identify", { source: node.source.value, imported });
    }
  };

  const addVariables = (node: Node, ancestors: Node[]) => {
    const scope = nearest(ancestors, node.kind === "var" ? FUNCTION_LIKE : BLOCK_LIKE);
    for (const decl of node.declarations as Node[]) {
      // `require("x") as T` and `(obj as T)` read the same value as without the cast.
      const value: Node | null = decl.init ? unwrapTs(decl.init) : null;
      const required = requiredModule(value);
      if (required !== null && decl.id.type === "Identifier") {
        // `const errors = require("x")` reads x's exports like `import * as errors from "x"`.
        fromRequire.push({
          binding: add(decl.id, scope, false, { source: required, imported: "*" }),
          requireAt: value!.callee.start,
        });
        continue;
      }
      const init = value?.type === "Identifier" ? value : null;
      if ((required === null && !init) || decl.id.type !== "ObjectPattern") {
        for (const id of patternNames(decl.id)) add(id, scope);
        continue;
      }
      const keyOf = (prop: Node) =>
        prop.computed ? null : prop.key?.type === "Identifier" ? prop.key.name : staticString(prop.key);
      if (init) {
        // `const { a, b: c } = obj` reads properties of obj.
        for (const prop of decl.id.properties as Node[]) {
          const key = prop.type === "RestElement" ? null : keyOf(prop);
          const target = prop.type === "RestElement" ? prop.argument : prop.value;
          if (key !== null && target.type === "Identifier") add(target, scope).property = { object: init, key };
          else for (const id of patternNames(target)) add(id, scope);
        }
        continue;
      }
      const keys = (decl.id.properties as Node[]).filter((p) => p.type !== "RestElement").map(keyOf);
      // `const { a, b: c } = require("x")` imports a and b from x.
      for (const prop of decl.id.properties as Node[]) {
        if (prop.type === "RestElement") {
          // `...rest` holds every other export of x, like a namespace import without the listed names.
          if (prop.argument.type === "Identifier" && !keys.includes(null)) {
            const omit = keys as string[];
            fromRequire.push({
              binding: add(prop.argument, scope, false, { source: required!, imported: "*", omit }),
              requireAt: value!.callee.start,
            });
          } else {
            for (const id of patternNames(prop.argument)) add(id, scope);
          }
          continue;
        }
        const key = keyOf(prop);
        if (prop.value.type === "Identifier" && key !== null) {
          const binding = add(prop.value, scope, isRuntimeSource(required, runtimeModule) && key === "identify", {
            source: required!,
            imported: key,
          });
          fromRequire.push({ binding, requireAt: value!.callee.start });
        } else {
          for (const id of patternNames(prop.value)) add(id, scope);
        }
      }
    }
  };

  const ancestors: Node[] = [];
  const visit = (node: Node) => {
    // Ambient declarations (`declare const Error: ...`, `declare global { ... }`) describe values that exist
    // elsewhere; they declare nothing in this file, so they must not shadow a built-in. A declared
    // module's whole subtree is ambient, so skip it without descending.
    if (node.type === "TSModuleDeclaration" && node.declare === true) return;
    if (!(node.declare === true && (node.type === "VariableDeclaration" || node.type === "ClassDeclaration"))) {
      switch (node.type) {
        case "ImportDeclaration":
          addImport(node);
          break;
        case "VariableDeclaration":
          addVariables(node, ancestors);
          break;
        case "FunctionDeclaration":
        case "ClassDeclaration":
        case "TSEnumDeclaration":
        case "TSImportEqualsDeclaration":
          if (node.id?.type === "Identifier") {
            add(node.id, nearest(ancestors, BLOCK_LIKE));
            if (node.type === "ClassDeclaration") add(node.id, node);
          }
          if (node.type === "FunctionDeclaration") addParams(node);
          break;
        case "TSModuleDeclaration":
          if (node.id?.type === "Identifier" && !node.declare) add(node.id, nearest(ancestors, BLOCK_LIKE));
          break;
        case "FunctionExpression":
        case "ClassExpression":
          if (node.id?.type === "Identifier") add(node.id, node);
          if (node.type === "FunctionExpression") addParams(node);
          break;
        case "ArrowFunctionExpression":
        case "ObjectMethod":
        case "ClassMethod":
        case "ClassPrivateMethod":
          addParams(node);
          break;
        case "CatchClause":
          for (const id of patternNames(node.param)) add(id, node);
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
          if (child !== null && typeof child === "object" && typeof child.type === "string") visit(child);
        }
      } else if (value !== null && typeof value === "object" && typeof value.type === "string") {
        visit(value);
      }
    }
    ancestors.pop();
  };
  visit(program);
  // A destructured require() is a module import only when `require` is the CommonJS global,
  // not a local function (createRequire results keep their v0.1 handling for identify()).
  if (fromRequire.length > 0) {
    const index = new ScopeIndex(bindings);
    for (const { binding, requireAt } of fromRequire) {
      if (index.resolve("require", requireAt) !== null) delete binding.import;
    }
  }
  return bindings;
}

export class ScopeIndex {
  private readonly byName: Map<string, Binding[]>;
  /** Declarations whose value may change: assigned to or declared more than once (filled by collectFacts). */
  readonly mutable = new Set<number>();
  /** Declarations whose properties are written to (filled by collectFacts). */
  readonly memberWritten = new Set<number>();

  constructor(bindings: Binding[]) {
    this.byName = groupBy(bindings, (b) => b.name);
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
      if (list.length < 2) continue;
      const first = new Map<string, number>();
      for (const b of list) {
        const key = b.scopeStart + ":" + b.scopeEnd;
        const prior = first.get(key);
        if (prior === undefined) first.set(key, b.declStart);
        else if (prior !== b.declStart) {
          out.add(prior);
          out.add(b.declStart);
        }
      }
    }
    return out;
  }

  declaredNames(): Iterable<string> {
    return this.byName.keys();
  }

  declares(name: string): boolean {
    return this.byName.has(name);
  }
}
