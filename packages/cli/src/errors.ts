/**
 * Which names construct or create errors.
 *
 * Callsign transforms an expression only when it can prove, from source it has
 * scanned, that the expression creates a new error object:
 *
 * - `new X(...)` where `X` is a built-in error constructor, or a class whose
 *   `extends` chain (through local declarations and relative imports/exports)
 *   ends at a built-in error constructor;
 * - `Error(...)` called without `new` (built-ins only);
 * - `f(...)` where `f` is an error factory: a non-async, non-generator function
 *   declared with `function` or `const`, every `return` of which returns one of
 *   the above.
 * - `obj.f(...)` and `new obj.X(...)`, where `obj` is a namespace import of a
 *   scanned file, a `const` object literal, or a class with static members, and
 *   the property resolves to one of the above. The object must not be written to
 *   (`obj.f = ...`, `delete obj.f`, `Object.assign(obj, ...)`) in the file that
 *   declares it or the file that uses it.
 *
 * - imports from packages listed in packages.ts (or `packageErrors` in the config),
 *   and imports through TypeScript path aliases, which are followed like relative ones.
 * - `new X(...)` where `X` is a `const` (or a property of a `const` object) holding the
 *   result of a known package class factory: `const X = createError("CODE", "msg")`
 *   with `@fastify/error`. Calling `X(...)` without `new` counts only when the package's
 *   classes are known to allow it.
 *
 * Anything that cannot be proven (unknown package imports, computed or dynamic
 * member access, reassigned names, cycles) is reported as ambiguous instead.
 */
import { posix } from "node:path";
import type { AliasResolver } from "./aliases.js";
import { forEachChild, patternNames, unwrapTs, type Node } from "./ast.js";
import { packageErrors, type PackageErrors } from "./packages.js";
import type { ScopeIndex } from "./scope.js";
import type { SubpathImportResolver } from "./workspaces.js";

/** Built-in constructors recognized as errors. */
export const SUPPORTED_CONSTRUCTORS = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "EvalError",
  "URIError",
  "AggregateError",
  "DOMException",
]);

/** Built-ins that also create an error when called without `new` (`DOMException()` throws instead). */
export const CALLABLE_CONSTRUCTORS = new Set([...SUPPORTED_CONSTRUCTORS].filter((n) => n !== "DOMException"));

/** Which argument holds the message: `new AggregateError(errors, message)`. */
export function messageArgument(kind: string): number {
  return kind === "AggregateError" ? 1 : 0;
}

/** What a name at some position refers to. */
export type Ref =
  | { t: "global"; name: string }
  | { t: "local"; file: string; decl: number }
  /** `omit`: names a `...rest` of a required module leaves out. */
  | { t: "import"; file: string; source: string; imported: string; omit?: string[] }
  /** A property of another value: `base.prop`. */
  | { t: "member"; base: Ref; prop: string }
  /** An export of a package Callsign does not scan; `path` is like `default.NotFound`. */
  | { t: "external"; module: string; path: string }
  | { t: "unknown"; reason: string };

/** How a factory produces its return value. */
type Produced =
  | { how: "new" | "call"; ref: Ref; name: string; start: number }
  /** The function's own `index`th parameter, returned as is (a wrapper that annotates and returns its argument). */
  | { how: "param"; index: number }
  | { how: "identify" }
  | { how: "other"; localValue?: boolean };

interface ClassFact {
  name: string;
  /** null when the class has no `extends` clause. */
  superRef: Ref | null;
  /** True when its constructor has `return <value>`, which can replace the constructed object. */
  constructorReturns: boolean;
}

/** `const X = make(...)`: a value returned by a call, which may be a class from a class factory. */
interface MadeFact {
  name: string;
  ref: Ref;
  callee: string;
}

interface FactoryFact {
  name: string;
  returns: Produced[];
  /** True unless every path through the body ends in `return` or `throw`. */
  fallsThrough: boolean;
}

export interface FileFacts {
  file: string;
  classes: Map<number, ClassFact>;
  factories: Map<number, FactoryFact>;
  /** Declarations holding the result of a call (`const X = createError(...)`, `{ X: createError(...) }`). */
  made: Map<number, MadeFact>;
  /** Exported name -> what it refers to (a local declaration or a re-export). */
  exports: Map<string, Ref>;
  /** Sources of `export * from "..."`. */
  starExports: string[];
  /** Declarations whose binding is assigned to, or declared more than once, somewhere in the file. */
  mutable: Set<number>;
  /** Objects (const object literals, classes) whose properties Callsign can follow: declaration -> property -> value. */
  members: Map<number, Map<string, Ref>>;
  /** Declarations whose properties are written somewhere in the file (`x.a = ...`, `delete x.a`, `Object.assign(x, ...)`). */
  memberWritten: Set<number>;
}

function refOf(id: Node, scope: ScopeIndex, file: string, depth = 0): Ref {
  const b = scope.resolve(id.name, id.start);
  if (!b) return { t: "global", name: id.name };
  // Checked before following imports: `let { f } = require("./x"); f = other;` must not resolve to x's f.
  if (scope.mutable.has(b.declStart)) {
    return {
      t: "unknown",
      reason: `\`${id.name}\` is reassigned or declared more than once, so its value here is not known`,
    };
  }
  if (b.import) return { t: "import", file, ...b.import };
  if (b.property) {
    // `const { X } = errors`: the same as reading `errors.X` here.
    const obj = b.property.object;
    const ob = scope.resolve(obj.name, obj.start);
    if (ob && scope.memberWritten.has(ob.declStart)) {
      return {
        t: "unknown",
        reason: `properties of \`${obj.name}\` are assigned in this file, so \`${id.name}\` is not known`,
      };
    }
    // `const { a } = b; const { b } = a;` refer to each other.
    if (depth > 16)
      return { t: "unknown", reason: `\`${id.name}\` is destructured from objects that refer to each other` };
    return { t: "member", base: refOf(obj, scope, file, depth + 1), prop: b.property.key };
  }
  return { t: "local", file, decl: b.declStart };
}

/** Static name of an object or class key (`a`, `"a"`, `1`). */
/** `./x`, `../x`, and the bare `.` and `..` (the current and parent directory's index). */
function isRelativeSource(source: string): boolean {
  return source === "." || source === ".." || source.startsWith("./") || source.startsWith("../");
}

function keyOf(key: Node): string | null {
  if (key.type === "Identifier") return key.name;
  if (key.type === "StringLiteral") return key.value as string;
  if (key.type === "NumericLiteral") return String(key.value);
  return null;
}

/** A computed key that is a string literal (`["a"]`), or null. */
function staticKey(key: Node): string | null {
  const k = unwrapTs(key);
  return k.type === "StringLiteral" ? (k.value as string) : null;
}

/** Function nodes that can be error factories. */
const FUNCTION_NODES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
]);

/** Static name of a member access (`a.b`, `a["b"]`), or null when computed. */
function propName(node: Node): string | null {
  if (!node.computed) return node.property.type === "Identifier" ? node.property.name : null;
  const p = unwrapTs(node.property);
  return p.type === "StringLiteral" ? (p.value as string) : null;
}

/**
 * What the callee of a `new` or call expression refers to: a plain name, or a
 * property of one (`errors.notFound`, `api.errors.notFound`). Null when it is
 * neither (`this.x`, `a[i]`, `make().x`, optional chains).
 */
export function calleeRef(callee: Node, scope: ScopeIndex, file: string): Ref | null {
  const c = unwrapTs(callee);
  if (c.type === "Identifier") return refOf(c, scope, file);
  if (c.type !== "MemberExpression") return null;
  const prop = propName(c);
  if (prop === null) return null;
  const obj = unwrapTs(c.object);
  if (obj.type === "Identifier") {
    const b = scope.resolve(obj.name, obj.start);
    if (b && scope.memberWritten.has(b.declStart)) {
      return {
        t: "unknown",
        reason: `properties of \`${obj.name}\` are assigned in this file, so \`${obj.name}.${prop}\` is not known`,
      };
    }
  }
  const base = calleeRef(obj, scope, file);
  return base ? { t: "member", base, prop } : null;
}

/** `a`, `a.b.c`: the callee as written, for messages. */
function calleeName(node: Node): string {
  const n = unwrapTs(node);
  if (n.type === "Identifier") return n.name;
  if (n.type === "MemberExpression") return `${calleeName(n.object)}.${propName(n) ?? "[…]"}`;
  return "…";
}

/** Nodes with their own `return` statements. */
const OWN_RETURNS = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
  "ClassDeclaration",
  "ClassExpression",
]);

/** `Object.<method>` where `Object` is the global. */
function isGlobalObjectMethod(callee: Node | undefined, scope: ScopeIndex): boolean {
  return (
    callee?.type === "MemberExpression" &&
    callee.object?.type === "Identifier" &&
    callee.object.name === "Object" &&
    scope.resolve("Object", callee.object.start) === null
  );
}

/** `return` arguments of a function body, not descending into nested functions or classes. */
function returnsOf(fn: Node): (Node | null)[] {
  if (fn.body.type !== "BlockStatement") return [fn.body];
  const out: (Node | null)[] = [];
  const visit = (node: Node) => {
    if (node.type === "ReturnStatement") out.push(node.argument ?? null);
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
          if (
            child !== null &&
            typeof child === "object" &&
            typeof child.type === "string" &&
            !OWN_RETURNS.has(child.type)
          )
            visit(child);
        }
      } else if (
        value !== null &&
        typeof value === "object" &&
        typeof value.type === "string" &&
        !OWN_RETURNS.has(value.type)
      ) {
        visit(value);
      }
    }
  };
  visit(fn.body);
  return out;
}

/**
 * Whether control can never reach the end of the statement. Conservative:
 * loops, switches and labeled statements are assumed to fall through.
 */
function terminates(s: Node | null | undefined): boolean {
  if (!s) return false;
  switch (s.type) {
    case "ReturnStatement":
    case "ThrowStatement":
      return true;
    case "BlockStatement":
      return (s.body as Node[]).some(terminates);
    case "IfStatement":
      return terminates(s.consequent) && terminates(s.alternate);
    case "TryStatement":
      return terminates(s.finalizer) || (terminates(s.block) && (!s.handler || terminates(s.handler.body)));
    case "SwitchStatement": {
      // With a `default` and no `break`, every case runs on into the last one, so the switch ends
      // the way the last case does. Any `break` (even one for an inner loop) is treated as an exit.
      const cases = s.cases as Node[];
      const last = cases[cases.length - 1];
      return (
        cases.some((c) => c.test === null) &&
        !cases.some(containsBreak) &&
        !!last &&
        (last.consequent as Node[]).some(terminates)
      );
    }
    default:
      return false;
  }
}

/** Whether a `break` appears in the node, outside nested functions. */
function containsBreak(node: Node): boolean {
  if (node.type === "BreakStatement") return true;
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
        if (
          child !== null &&
          typeof child === "object" &&
          typeof child.type === "string" &&
          !OWN_RETURNS.has(child.type) &&
          containsBreak(child)
        )
          return true;
      }
    } else if (
      value !== null &&
      typeof value === "object" &&
      typeof value.type === "string" &&
      !OWN_RETURNS.has(value.type) &&
      containsBreak(value)
    ) {
      return true;
    }
  }
  return false;
}

/** `Object.assign(<target>, ...)`, which returns its first argument. */
export function isObjectAssign(e: Node, scope: ScopeIndex): boolean {
  return (
    e.type === "CallExpression" &&
    isGlobalObjectMethod(e.callee, scope) &&
    propName(e.callee) === "assign" &&
    e.arguments.length >= 1 &&
    e.arguments[0].type !== "SpreadElement"
  );
}

/** `const x = <init>` declarations whose binding is a plain name: declaration position -> initializer. */
export function constInitializers(program: Node): Map<number, Node> {
  const inits = new Map<number, Node>();
  const visit = (node: Node) => {
    if (node.type === "VariableDeclaration" && node.kind === "const") {
      for (const d of node.declarations as Node[])
        if (d.id?.type === "Identifier" && d.init) inits.set(d.id.start, d.init);
    }
    forEachChild(node, visit);
  };
  visit(program);
  return inits;
}

/** `Object.<method>(x, ...)` calls that change `x`; `keys`, `entries`, `values`, `freeze`... leave its properties alone. */
const MUTATING_OBJECT_METHODS = new Set(["assign", "defineProperty", "defineProperties", "setPrototypeOf"]);

/** A computed name (`Object[m](x)`) is not known to be harmless, so it counts as mutating. */
function isMutatingObjectMethod(callee: Node): boolean {
  const name = propName(callee);
  return name === null || MUTATING_OBJECT_METHODS.has(name);
}

type Declare = (decl: number, node: Node, name: string) => void;

/** ES module exports and CommonJS `module.exports` / `exports.x` assignments at the top level. */
function collectExports(program: Node, scope: ScopeIndex, facts: FileFacts, declare: Declare): void {
  const { file, exports } = facts;
  for (const stmt of program.body as Node[]) {
    if (stmt.type === "ExportNamedDeclaration" && stmt.exportKind !== "type") {
      const source = stmt.source?.value as string | undefined;
      for (const spec of (stmt.specifiers ?? []) as Node[]) {
        // `export * as errors from "./errors"`: `errors` is that module's namespace.
        if (spec.type === "ExportNamespaceSpecifier" && source !== undefined) {
          exports.set((spec.exported.name ?? spec.exported.value) as string, {
            t: "import",
            file,
            source,
            imported: "*",
          });
          continue;
        }
        if (spec.type !== "ExportSpecifier" || spec.exportKind === "type") continue;
        const exported = (spec.exported.name ?? spec.exported.value) as string;
        const local = (spec.local.name ?? spec.local.value) as string;
        exports.set(
          exported,
          source !== undefined ? { t: "import", file, source, imported: local } : refOf(spec.local, scope, file),
        );
      }
    } else if (stmt.type === "ExportAllDeclaration" && stmt.exportKind !== "type") {
      if (!stmt.exported) facts.starExports.push(stmt.source.value as string);
      else
        exports.set((stmt.exported.name ?? stmt.exported.value) as string, {
          t: "import",
          file,
          source: stmt.source.value as string,
          imported: "*",
        });
    } else if (stmt.type === "ExportDefaultDeclaration") {
      const d = unwrapTs(stmt.declaration);
      if (d.type === "Identifier") exports.set("default", refOf(d, scope, file));
      else if (d.id) exports.set("default", { t: "local", file, decl: d.id.start });
      else {
        declare(d.start, d, "default");
        exports.set("default", { t: "local", file, decl: d.start });
      }
    } else if (stmt.type === "ExpressionStatement") {
      collectCommonJsExport(stmt.expression, scope, facts, declare);
    }
  }
}

/** Values written in place that `declare` can follow. */
const INLINE_VALUES = new Set(["ClassExpression", "FunctionExpression", "ArrowFunctionExpression", "ObjectExpression"]);

/** CommonJS: `module.exports = { A, B: C }`, `exports.A = A`, `module.exports.A = A`. */
function collectCommonJsExport(e: Node, scope: ScopeIndex, facts: FileFacts, declare: Declare): void {
  const { file, exports } = facts;
  if (e.type !== "AssignmentExpression" || e.operator !== "=") return;
  const isModuleExports = (n: Node) =>
    n.type === "MemberExpression" &&
    !n.computed &&
    n.object.type === "Identifier" &&
    n.object.name === "module" &&
    n.property.name === "exports" &&
    scope.resolve("module", n.object.start) === null;
  const isExports = (n: Node) =>
    n.type === "Identifier" && n.name === "exports" && scope.resolve("exports", n.start) === null;
  const right = unwrapTs(e.right);
  // `const codes = { A: ..., B: ... }; module.exports = codes`: each property is an export.
  // Read through the object, so writes to it (`codes.A = ...`) still make A unknown.
  if (isModuleExports(e.left) && right.type === "Identifier") {
    const base = refOf(right, scope, file);
    const table = base.t === "local" ? facts.members.get(base.decl) : undefined;
    if (table) {
      for (const key of table.keys()) exports.set(key, { t: "member", base, prop: key });
      return;
    }
  }
  if (isModuleExports(e.left) && right.type === "ObjectExpression") {
    for (const p of right.properties as Node[]) {
      if ((p.type !== "ObjectProperty" && p.type !== "ObjectMethod") || p.computed || p.key.type !== "Identifier")
        continue;
      if (p.type === "ObjectMethod") {
        // `{ make() { ... } }`: a method declared in place.
        if (p.kind !== "method") continue;
        declare(p.start, p, p.key.name);
        exports.set(p.key.name, { t: "local", file, decl: p.start });
        continue;
      }
      const v = unwrapTs(p.value);
      if (v.type === "Identifier") exports.set(p.key.name, refOf(v, scope, file));
      else if (INLINE_VALUES.has(v.type)) {
        // An inline class, function or nested object.
        declare(v.start, v, p.key.name);
        exports.set(p.key.name, { t: "local", file, decl: v.start });
      }
    }
    return;
  }
  const left = e.left;
  if (
    left.type !== "MemberExpression" ||
    left.computed ||
    left.property.type !== "Identifier" ||
    !(isExports(left.object) || isModuleExports(left.object))
  ) {
    return;
  }
  const name = left.property.name as string;
  if (exports.has(name)) {
    exports.set(name, { t: "unknown", reason: `export "${name}" is assigned more than once` });
  } else if (right.type === "Identifier") {
    exports.set(name, refOf(right, scope, file));
  } else if (
    right.type === "ClassExpression" ||
    right.type === "FunctionExpression" ||
    right.type === "ArrowFunctionExpression"
  ) {
    declare(right.start, right, name);
    exports.set(name, { t: "local", file, decl: right.start });
  }
}

export function collectFacts(
  program: Node,
  scope: ScopeIndex,
  file: string,
  isRuntimeIdentify: (callee: Node) => boolean,
  /** Filled with `const x = <init>` initializers during the fact pass (avoids a second traversal). */
  constInits: Map<number, Node> = new Map(),
): FileFacts {
  const facts: FileFacts = {
    file,
    classes: new Map(),
    factories: new Map(),
    made: new Map(),
    exports: new Map(),
    starExports: [],
    mutable: scope.mutable,
    members: new Map(),
    memberWritten: scope.memberWritten,
  };

  const classFact = (cls: Node, name: string): ClassFact => {
    const sup = cls.superClass ? unwrapTs(cls.superClass) : null;
    let superRef: Ref | null = null;
    if (sup) {
      // A name, or a property of one: `extends Error`, `extends createError.HttpError`.
      superRef = calleeRef(sup, scope, file) ?? {
        t: "unknown",
        reason: "its superclass is not a name or a property of a name",
      };
    }
    const ctor = (cls.body.body as Node[]).find((m) => m.type === "ClassMethod" && m.kind === "constructor");
    const constructorReturns = ctor ? returnsOf(ctor).some((arg) => arg !== null) : false;
    return { name, superRef, constructorReturns };
  };

  /**
   * What a returned expression can be. Besides `new X()` and `f()`: each branch of
   * `a ? b : c`, the target of `Object.assign(target, ...)`, and a `const` declared
   * inside this function (`const err = new Error(); err.status = 404; return err;`),
   * which holds a new object on every call. A `const` from outside the function could
   * be the same object every time, so it is not followed.
   */
  const produced = (arg: Node | null, fn: Node, depth = 0): Produced[] => {
    const e = arg ? unwrapTs(arg) : null;
    if (!e || depth > 8) return [{ how: "other" }];
    if (e.type === "ConditionalExpression")
      return [...produced(e.consequent, fn, depth + 1), ...produced(e.alternate, fn, depth + 1)];
    if (isObjectAssign(e, scope)) return produced(e.arguments[0], fn, depth + 1);
    if (e.type === "Identifier") {
      const b = scope.resolve(e.name, e.start);
      const local = b && !scope.mutable.has(b.declStart) && b.scopeStart >= fn.start && b.scopeEnd <= fn.end;
      const init = local ? constInits.get(b.declStart) : undefined;
      if (init) return produced(init, fn, depth + 1);
      // A parameter that is never reassigned: the function hands its argument back.
      const index = local
        ? (fn.params as Node[]).findIndex((p) => p.type === "Identifier" && p.start === b.declStart)
        : -1;
      return index >= 0
        ? [{ how: "param", index }]
        : [{ how: "other", localValue: !!b && b.scopeStart >= fn.start && b.scopeEnd <= fn.end }];
    }
    if (e.type === "NewExpression" || e.type === "CallExpression") {
      if (e.type === "CallExpression" && isRuntimeIdentify(e.callee)) return [{ how: "identify" }];
      const ref = calleeRef(e.callee, scope, file);
      if (!ref) return [{ how: "other" }];
      const how = e.type === "NewExpression" ? "new" : "call";
      return [{ how, ref, name: calleeName(e.callee), start: e.start }];
    }
    return [{ how: "other" }];
  };

  const factoryFact = (fn: Node, name: string): FactoryFact | null => {
    if (fn.async || fn.generator) return null;
    const returns: Produced[] = returnsOf(fn).flatMap((arg) => produced(arg, fn));
    const fallsThrough = fn.body.type === "BlockStatement" && !terminates(fn.body);
    return returns.length > 0 ? { name, returns, fallsThrough } : null;
  };

  /** `Object.freeze({...})` and `{...} as const` are read as the object literal itself. */
  const objectLiteral = (node: Node): Node | null => {
    const n = unwrapTs(node);
    if (n.type === "ObjectExpression") return n;
    if (
      n.type === "CallExpression" &&
      n.arguments.length === 1 &&
      isGlobalObjectMethod(n.callee, scope) &&
      propName(n.callee) === "freeze"
    ) {
      return objectLiteral(n.arguments[0]);
    }
    return null;
  };

  /** A property value: a name, or an inline function, class or nested object declared in place. */
  const memberValue = (value: Node, key: string): Ref => {
    const v = unwrapTs(value);
    if (v.type === "Identifier") return refOf(v, scope, file);
    declare(v.start, v, key);
    return { t: "local", file, decl: v.start };
  };

  /** A method declared in place: recorded as a possible factory. */
  const method = (m: Node, key: string): Ref => {
    declare(m.start, m, key);
    return { t: "local", file, decl: m.start };
  };

  /** Static members of a class: `Errors.notFound()`. */
  const classMembers = (cls: Node, name: string): Map<string, Ref> => {
    const table = new Map<string, Ref>();
    for (const m of cls.body.body as Node[]) {
      if (!m.static || m.computed) continue;
      const key = keyOf(m.key);
      if (key === null) continue;
      if (m.type === "ClassMethod" && m.kind === "method") table.set(key, method(m, key));
      else if (m.type === "ClassProperty" && m.value) table.set(key, memberValue(m.value, key));
      else table.set(key, { t: "unknown", reason: `\`${name}.${key}\` is not a plain method or value` });
    }
    return table;
  };

  /** Properties of an object literal, or null when a spread or computed key makes them unknowable. */
  const objectMembers = (obj: Node): Map<string, Ref> | null => {
    const table = new Map<string, Ref>();
    for (const p of obj.properties as Node[]) {
      // A spread can add or replace any property, so nothing in this object can be trusted.
      if (p.type === "SpreadElement") return null;
      const key = p.computed ? staticKey(p.key) : keyOf(p.key);
      if (key === null) return null;
      if (p.type === "ObjectMethod" && p.kind === "method") table.set(key, method(p, key));
      else if (p.type === "ObjectProperty") table.set(key, memberValue(p.value, key));
      else table.set(key, { t: "unknown", reason: `\`${key}\` is a getter or setter` });
    }
    return table;
  };

  const declare: Declare = (decl, node, name) => {
    if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
      facts.classes.set(decl, classFact(node, name));
      facts.members.set(decl, classMembers(node, name));
    } else if (FUNCTION_NODES.has(node.type)) {
      const f = factoryFact(node, name);
      if (f) facts.factories.set(decl, f);
    } else {
      const obj = objectLiteral(node);
      const table = obj && objectMembers(obj);
      if (table) facts.members.set(decl, table);
      else if (!obj && node.type === "CallExpression") {
        const ref = calleeRef(node.callee, scope, file);
        if (ref) facts.made.set(decl, { name, ref, callee: calleeName(node.callee) });
      }
    }
  };

  const visitDecl = (node: Node, ancestorIsExport: boolean) => {
    if ((node.type === "ClassDeclaration" || node.type === "FunctionDeclaration") && node.id) {
      declare(node.id.start, node, node.id.name);
      if (ancestorIsExport) facts.exports.set(node.id.name, { t: "local", file, decl: node.id.start });
    } else if (node.type === "VariableDeclaration") {
      for (const d of node.declarations as Node[]) {
        if (!d.init) continue;
        // Only `const` bindings are trusted not to be reassigned.
        if (node.kind !== "const") continue;
        if (d.id?.type === "ObjectPattern" || d.id?.type === "ArrayPattern") {
          // `export const { NotFound } = codes`: each name is exported, read like `codes.NotFound`.
          if (ancestorIsExport) for (const id of patternNames(d.id)) facts.exports.set(id.name, refOf(id, scope, file));
          continue;
        }
        if (d.id?.type !== "Identifier") continue;
        const init = unwrapTs(d.init);
        declare(d.id.start, init, d.id.name);
        if (init.type === "ClassExpression" && init.id) declare(init.id.start, init, init.id.name);
        if (ancestorIsExport) facts.exports.set(d.id.name, { t: "local", file, decl: d.id.start });
      }
    }
  };

  // One pass records mutability, const initializers and declarations. Declarations are
  // processed afterwards in source order (once every mutation is known), matching the
  // separate passes this replaces.
  for (const d of scope.redeclared()) scope.mutable.add(d);
  type DeclEntry = { kind: "decl"; node: Node; exported: boolean } | { kind: "expr"; node: Node };
  const entries: DeclEntry[] = [];
  const visit = (node: Node, parent: Node | null) => {
    // A binding is mutable when assigned after its declaration or declared more than once.
    let written: Node[] | null = null;
    // Writes to a property: `x.a = ...`, `x.a.b++`, `delete x.a`, `Object.assign(x, ...)`, `Object.defineProperty(x, ...)`.
    let target: Node | null = null;
    let memberCall = false;
    switch (node.type) {
      case "AssignmentExpression":
        written = patternNames(node.left);
        target = node.left as Node | null;
        break;
      case "UpdateExpression":
        written = patternNames(node.argument);
        target = node.argument as Node | null;
        break;
      case "ForInStatement":
      case "ForOfStatement":
        if (node.left.type !== "VariableDeclaration") written = patternNames(node.left);
        break;
      case "UnaryExpression":
        if (node.operator === "delete") target = node.argument as Node | null;
        break;
      case "CallExpression":
        if (isGlobalObjectMethod(node.callee, scope) && isMutatingObjectMethod(node.callee)) {
          target = (node.arguments[0] as Node | undefined) ?? null;
          memberCall = true;
        }
        break;
      case "VariableDeclaration":
        if (node.kind === "const") {
          for (const d of node.declarations as Node[])
            if (d.id?.type === "Identifier" && d.init) constInits.set(d.id.start, d.init);
        }
        entries.push({ kind: "decl", node, exported: parent?.type === "ExportNamedDeclaration" });
        break;
      case "ClassDeclaration":
      case "FunctionDeclaration":
        entries.push({ kind: "decl", node, exported: parent?.type === "ExportNamedDeclaration" });
        break;
      case "ClassExpression":
      case "FunctionExpression":
        if (node.id && parent?.type !== "VariableDeclarator") entries.push({ kind: "expr", node });
        break;
    }
    if (written) {
      for (const id of written) {
        const b = scope.resolve(id.name, id.start);
        if (b) scope.mutable.add(b.declStart);
      }
    }
    if (target) {
      let root: Node | null = unwrapTs(target);
      const isMember = root.type === "MemberExpression";
      while (root.type === "MemberExpression") root = unwrapTs(root.object);
      if (root.type === "Identifier" && (isMember || memberCall)) {
        const b = scope.resolve(root.name, root.start);
        if (b) scope.memberWritten.add(b.declStart);
      }
    }

    // Declarations anywhere in the file (classes and factories may be nested in modules or blocks).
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
          if (child !== null && typeof child === "object" && typeof child.type === "string") visit(child, node);
        }
      } else if (value !== null && typeof value === "object" && typeof value.type === "string") {
        visit(value, node);
      }
    }
  };
  visit(program, null);
  for (const entry of entries) {
    if (entry.kind === "decl") visitDecl(entry.node, entry.exported);
    else declare(entry.node.id.start, entry.node, entry.node.id.name);
  }

  collectExports(program, scope, facts, declare);
  return facts;
}

const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

export type Resolution =
  /** `callable`: only for class factories, whether their classes also work without `new`. */
  | { ok: true; kind: string | null; callable?: boolean }
  /** A factory whose results are already wrapped in identify(): nothing to do at call sites. */
  | { ok: false; identified: true }
  | { ok: false; identified?: false; reason: string };

/**
 * Imports of other packages in the same workspace (`@acme/errors`), followed like
 * relative imports. Built in scan.ts from workspaces.ts.
 */
export interface WorkspaceHook {
  /** Project-relative candidate paths when `source` names a workspace package inside this project, else null. */
  paths(source: string): string[] | null;
  /**
   * Whether an export (`path`, like `NotFound` or `default.NotFound`) of a workspace
   * package outside this project is an error class or factory, read from that
   * package's source. Undefined when `module` is not such a package.
   */
  resolve(module: string, path: string, want: "class" | "factory" | "class-factory"): Resolution | undefined;
}

export interface IndexOptions {
  /** TypeScript path aliases (`@/lib/errors`); none when omitted. */
  aliases?: AliasResolver | null;
  /** Node.js `package.json` `#imports` subpath resolver; none when omitted. */
  subpathImports?: SubpathImportResolver | null;
  /** Workspace packages imported by name; none when omitted. */
  workspace?: WorkspaceHook | null;
  /** Error classes and factories exported by packages; the built-in table when omitted. */
  packages?: PackageErrors;
}

/** Resolves error classes and factories across the scanned files of a project. */
export class ErrorIndex {
  private readonly aliases: AliasResolver | null;
  private readonly subpathImports: SubpathImportResolver | null;
  private readonly packages: PackageErrors;
  private readonly workspace: WorkspaceHook | null;

  constructor(
    private readonly files: Map<string, FileFacts>,
    private readonly options: IndexOptions = {},
    /** Facts that take the place of `files` entries (see `with`); small, so copying it is cheap. */
    private readonly overlay: ReadonlyMap<string, FileFacts> = new Map(),
  ) {
    this.aliases = options.aliases ?? null;
    this.subpathImports = options.subpathImports ?? null;
    this.workspace = options.workspace ?? null;
    this.packages = options.packages ?? packageErrors();
  }

  /**
   * An index with one file's facts replaced. The scanned files are shared, not copied: copying
   * them for every file made scanning quadratic in the number of files (see benchmark/cli-scale).
   */
  with(facts: FileFacts): ErrorIndex {
    return new ErrorIndex(this.files, this.options, new Map(this.overlay).set(facts.file, facts));
  }

  private facts(file: string): FileFacts | undefined {
    return this.overlay.get(file) ?? this.files.get(file);
  }

  /** Resolve a relative, `#imports`, path-aliased or in-project workspace module specifier to a scanned file, or null. */
  resolveModule(from: string, source: string): string | null {
    const relative = isRelativeSource(source);
    const bases = relative
      ? [posix.normalize(posix.join(posix.dirname(from), source))]
      : [
          ...(source.startsWith("#") ? (this.subpathImports?.(from, source) ?? []) : []),
          ...(this.aliases?.(from, source)?.candidates ?? []),
          ...(this.workspace?.paths(source) ?? []),
        ];
    for (const base of bases) {
      const found = this.findFile(base);
      if (found) return found;
    }
    return null;
  }

  /** The scanned file a project-relative path (with or without extension, or a directory) names, or null. */
  findFile(base: string): string | null {
    const stem = base.replace(/\.(m|c)?jsx?$/, "");
    const candidates = [base, ...EXTENSIONS.map((e) => stem + e), ...EXTENSIONS.map((e) => `${base}/index${e}`)];
    return candidates.find((c) => this.facts(c) !== undefined) ?? null;
  }

  /** Whether a bare specifier matches a `paths` alias (whether or not the target is scanned). A `baseUrl`-only match does not count: it also matches every package name. */
  private isAliased(from: string, source: string): boolean {
    return this.aliases?.(from, source)?.viaPaths === true;
  }

  /** Follow imports, re-exports and object properties to a declaration or a global. */
  private deref(ref: Ref, seen = new Set<string>()): Exclude<Ref, { t: "import" } | { t: "member" }> {
    if (ref.t === "member") return this.derefMember(ref, seen);
    if (ref.t !== "import") return ref;
    const key = `${ref.file}\0${ref.source}\0${ref.imported}`;
    if (seen.has(key)) return { t: "unknown", reason: "its imports form a cycle" };
    seen.add(key);
    const target = this.resolveModule(ref.file, ref.source);
    if (!target) {
      if (isRelativeSource(ref.source))
        return { t: "unknown", reason: `it is imported from "${ref.source}", which is not a scanned file` };
      if (this.isAliased(ref.file, ref.source)) {
        return {
          t: "unknown",
          reason: `it is imported from "${ref.source}", a path alias that does not lead to a scanned file`,
        };
      }
      if (ref.source.startsWith("#")) {
        return {
          t: "unknown",
          reason: `it is imported from "${ref.source}", a package subpath import that does not lead to a scanned file`,
        };
      }
      if (this.workspace?.paths(ref.source)) {
        return {
          t: "unknown",
          reason: `it is imported from "${ref.source}", a workspace package whose source file Callsign could not find among the scanned files`,
        };
      }
      return { t: "external", module: ref.source, path: ref.imported };
    }
    if (ref.imported === "*") return { t: "unknown", reason: "it is accessed through a namespace import" };
    const facts = this.facts(target)!;
    const exported = facts.exports.get(ref.imported);
    if (exported) return this.deref(exported, seen);
    if (ref.imported !== "default") {
      for (const star of facts.starExports) {
        const r = this.deref({ t: "import", file: target, source: star, imported: ref.imported }, seen);
        if (r.t !== "unknown") return r;
      }
    }
    return { t: "unknown", reason: `"${ref.source}" has no export named "${ref.imported}" that Callsign can follow` };
  }

  /** The namespace import `ref` stands for, directly or through re-exports (`export * as ns from "..."`), or null. */
  private namespaceOf(ref: Ref): Extract<Ref, { t: "import" }> | null {
    let cur: Ref = ref;
    for (let depth = 0; depth < 16 && cur.t === "import"; depth++) {
      if (cur.imported === "*") return cur;
      const target = this.resolveModule(cur.file, cur.source);
      const next: Ref | undefined = target ? this.facts(target)?.exports.get(cur.imported) : undefined;
      if (!next) return null;
      cur = next;
    }
    return null;
  }

  private derefMember(
    ref: Extract<Ref, { t: "member" }>,
    seen: Set<string>,
  ): Exclude<Ref, { t: "import" } | { t: "member" }> {
    // `import * as errors from "./errors"`: `errors.notFound` is that module's export.
    // Also `import { errors } from "./index"` where index has `export * as errors from "./errors"`.
    const ns = this.namespaceOf(ref.base);
    if (ns) {
      if (ns.omit?.includes(ref.prop))
        return { t: "unknown", reason: `\`${ref.prop}\` is left out of the object by \`...rest\`` };
      const { omit: _, ...base } = ns;
      return this.deref({ ...base, imported: ref.prop }, seen);
    }
    const base = this.deref(ref.base, seen);
    if (base.t === "unknown") return base;
    if (base.t === "external") return { ...base, path: base.path === "*" ? ref.prop : `${base.path}.${ref.prop}` };
    if (base.t === "global") return { t: "unknown", reason: `\`${base.name}\` is not declared in scanned source` };
    const facts = this.facts(base.file);
    const table = facts?.members.get(base.decl);
    if (!facts || !table)
      return {
        t: "unknown",
        reason: `\`.${ref.prop}\` is read from a value that is not an object literal or class Callsign can follow`,
      };
    if (facts.mutable.has(base.decl) || facts.memberWritten.has(base.decl)) {
      return {
        t: "unknown",
        reason: `the object holding \`${ref.prop}\` is modified in ${base.file}, so its value here is not known`,
      };
    }
    const value = table.get(ref.prop);
    if (!value) return { t: "unknown", reason: `the object has no property \`${ref.prop}\` that Callsign can follow` };
    return this.deref(value, seen);
  }

  /**
   * Follow `ref` to a built-in (`ok` with its name as kind) or to a declaration in
   * a scanned file. `missing` is the reason when a global is not a known error;
   * `cycle` when the declaration was already visited.
   */
  private lookup(
    ref: Ref,
    seen: Set<string>,
    reasons: { missing: (name: string) => string; cycle: string },
    want: "class" | "factory" | "class-factory",
  ): Resolution | { facts: FileFacts | undefined; decl: number } {
    const r = this.deref(ref);
    if (r.t === "unknown") return { ok: false, reason: r.reason };
    if (r.t === "external") {
      // A namespace import or require() of a CommonJS module that is itself a function (`createError(404)`).
      const path = r.path === "*" ? "default" : r.path;
      // A name listed in packageErrors (or built in) wins; otherwise a workspace package's source is read.
      const entry = this.packages.get(r.module)?.get(path);
      if (entry?.type === want) return { ok: true, kind: entry.kind, callable: entry.callable };
      const fromWorkspace = this.workspace?.resolve(r.module, path, want);
      if (fromWorkspace) return fromWorkspace;
      const name = path === "default" ? "the default export" : `\`${path}\``;
      const what = want === "class-factory" ? "error class factory" : `error ${want}`;
      return {
        ok: false,
        reason: `it is imported from "${r.module}", and ${name} is not a known ${what} of that package (add it to packageErrors in callsign.config.json if it is one)`,
      };
    }
    if (r.t === "global") {
      if (want === "class-factory") return { ok: false, reason: reasons.missing(r.name) };
      const known = want === "class" ? SUPPORTED_CONSTRUCTORS : CALLABLE_CONSTRUCTORS;
      return known.has(r.name) ? { ok: true, kind: r.name } : { ok: false, reason: reasons.missing(r.name) };
    }
    const key = `${r.file}\0${r.decl}`;
    if (seen.has(key)) return { ok: false, reason: reasons.cycle };
    seen.add(key);
    return { facts: this.facts(r.file), decl: r.decl };
  }

  /**
   * `const X = createError(...)`: whether `new X()` (or `X()`) creates an error. Only
   * when the callee is a known package class factory; the kind is the name `X` is stored under.
   */
  private madeClass(facts: FileFacts, decl: number, made: MadeFact, how: "new" | "call"): Resolution {
    if (facts.mutable.has(decl)) {
      return {
        ok: false,
        reason: `\`${made.name}\` is reassigned or declared more than once, so its value here is not known`,
      };
    }
    const factory = this.lookup(
      made.ref,
      new Set(),
      {
        missing: (name) => `\`${name}\` is not a known error class factory`,
        cycle: "it is defined in a cycle",
      },
      "class-factory",
    );
    if (!("ok" in factory)) {
      return {
        ok: false,
        reason: `\`${made.name}\` holds the result of \`${made.callee}(...)\`, which is not a known error class factory`,
      };
    }
    if (!factory.ok)
      return {
        ok: false,
        reason: `\`${made.name}\` holds the result of \`${made.callee}(...)\`: ${"reason" in factory ? factory.reason : ""}`,
      };
    if (how === "call" && !factory.callable) {
      return {
        ok: false,
        reason: `\`${made.name}\` is an error class from \`${made.callee}(...)\`; call it with \`new\``,
      };
    }
    return { ok: true, kind: made.name };
  }

  /** Whether `new <ref>()` creates an error; kind is the class name. */
  constructs(ref: Ref, seen = new Set<string>()): Resolution {
    const found = this.lookup(
      ref,
      seen,
      {
        missing: (name) => `\`${name}\` is not a known error class`,
        cycle: "its class hierarchy is circular",
      },
      "class",
    );
    if ("ok" in found) return found;
    const { facts, decl } = found;
    const made = facts?.made.get(decl);
    if (made) return this.madeClass(facts!, decl, made, "new");
    const cls = facts?.classes.get(decl);
    if (!cls) return { ok: false, reason: "it is not a class declaration Callsign can follow" };
    if (facts!.mutable.has(decl)) {
      return {
        ok: false,
        reason: `\`${cls.name}\` is reassigned or declared more than once, so its value here is not known`,
      };
    }
    if (!cls.superRef) return { ok: false, reason: `class \`${cls.name}\` does not extend Error` };
    if (cls.constructorReturns) {
      return {
        ok: false,
        reason: `the constructor of \`${cls.name}\` returns a value, which may replace the new error`,
      };
    }
    const sup = this.constructs(cls.superRef, seen);
    if (sup.ok) return { ok: true, kind: cls.name };
    return {
      ok: false,
      reason: `class \`${cls.name}\` is not known to extend Error: ${"reason" in sup ? sup.reason : ""}`,
    };
  }

  /**
   * For a function in scanned source that returns its own `index`th parameter on every
   * path (`const mark = (e) => { e.flag = true; return e; }`), that index; otherwise null.
   * `mark(new Error())` then creates an error exactly when the argument does.
   */
  passesThrough(ref: Ref): number | null {
    const r = this.deref(ref);
    if (r.t !== "local") return null;
    const facts = this.facts(r.file);
    const fact = facts?.factories.get(r.decl);
    if (!facts || !fact || facts.mutable.has(r.decl) || fact.fallsThrough) return null;
    const first = fact.returns[0];
    if (first?.how !== "param") return null;
    return fact.returns.every((p) => p.how === "param" && p.index === first.index) ? first.index : null;
  }

  /** A mixed normalizer may return its input. Only its fresh branches can be marked. */
  freshBranches(ref: Ref): { file: string; starts: number[] } | null {
    const target = this.deref(ref);
    if (target.t !== "local") return null;
    const facts = this.facts(target.file);
    const factory = facts?.factories.get(target.decl);
    if (!facts || !factory || factory.fallsThrough || facts.mutable.has(target.decl)) return null;
    const returns = factory.returns;
    if (!returns.some((p) => p.how === "param" || (p.how === "other" && p.localValue))) return null;
    const starts = returns.flatMap((p) => (p.how === "new" && this.constructs(p.ref).ok ? [p.start] : []));
    return starts.length ? { file: target.file, starts } : null;
  }

  /** Whether `<ref>(...)` returns a new error: a built-in called without `new`, or an error factory. */
  creates(ref: Ref, seen = new Set<string>()): Resolution {
    const found = this.lookup(
      ref,
      seen,
      {
        missing: (name) => `\`${name}\` is not a known error factory`,
        cycle: "the factory is recursive",
      },
      "factory",
    );
    if ("ok" in found) return found;
    const { facts, decl } = found;
    const made = facts?.made.get(decl);
    if (made) return this.madeClass(facts!, decl, made, "call");
    const fact = facts?.factories.get(decl);
    if (!fact) return { ok: false, reason: "it is not a function Callsign recognizes as an error factory" };
    if (facts!.mutable.has(decl)) {
      return {
        ok: false,
        reason: `\`${fact.name}\` is reassigned or declared more than once, so the function called here is not known`,
      };
    }
    if (fact.fallsThrough) {
      return { ok: false, reason: `\`${fact.name}\` can finish without a \`return\`, so it may return undefined` };
    }
    if (fact.returns.every((p) => p.how === "identify")) return { ok: false, identified: true };
    const kinds = new Set<string | null>();
    for (const p of fact.returns) {
      if (p.how !== "new" && p.how !== "call") {
        return { ok: false, reason: `\`${fact.name}\` does not return a new error from every \`return\`` };
      }
      // Each branch gets its own copy of `seen`: only a declaration already on this path is a cycle,
      // not one that another `return` of the same factory also called.
      const res = p.how === "new" ? this.constructs(p.ref) : this.creates(p.ref, new Set(seen));
      if (!res.ok) {
        const why = "reason" in res ? `is ambiguous: ${res.reason}` : "is already identified";
        return { ok: false, reason: `\`${fact.name}\` returns \`${p.name}(...)\`, which ${why}` };
      }
      kinds.add(res.kind);
    }
    return { ok: true, kind: kinds.size === 1 ? [...kinds][0]! : null };
  }
}
