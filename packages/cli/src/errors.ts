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
 * Anything that cannot be proven (package imports, computed or dynamic member
 * access, reassigned names, path aliases, cycles) is reported as ambiguous instead.
 */
import { posix } from "node:path";
import { type Node, type ScopeIndex } from "./scope.js";

/** Built-in constructors recognized as errors. */
export const SUPPORTED_CONSTRUCTORS = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "EvalError",
  "URIError",
]);

/** What a name at some position refers to. */
export type Ref =
  | { t: "global"; name: string }
  | { t: "local"; file: string; decl: number }
  | { t: "import"; file: string; source: string; imported: string }
  /** A property of another value: `base.prop`. */
  | { t: "member"; base: Ref; prop: string }
  | { t: "unknown"; reason: string };

/** How a factory produces its return value. */
type Produced = { how: "new" | "call"; ref: Ref; name: string } | { how: "identify" } | { how: "other" };

interface ClassFact {
  name: string;
  /** null when the class has no `extends` clause. */
  superRef: Ref | null;
  /** True when its constructor has `return <value>`, which can replace the constructed object. */
  constructorReturns: boolean;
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

export function refOf(id: Node, scope: ScopeIndex, file: string): Ref {
  const b = scope.resolve(id.name, id.start);
  if (!b) return { t: "global", name: id.name };
  // Checked before following imports: `let { f } = require("./x"); f = other;` must not resolve to x's f.
  if (scope.mutable.has(b.declStart)) {
    return { t: "unknown", reason: `\`${id.name}\` is reassigned or declared more than once, so its value here is not known` };
  }
  if (b.import) return { t: "import", file, ...b.import };
  return { t: "local", file, decl: b.declStart };
}

/** Static name of an object or class key (`a`, `"a"`, `1`). */
function keyOf(key: Node): string | null {
  if (key.type === "Identifier") return key.name;
  if (key.type === "StringLiteral") return key.value as string;
  if (key.type === "NumericLiteral") return String(key.value);
  return null;
}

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
      return { t: "unknown", reason: `properties of \`${obj.name}\` are assigned in this file, so \`${obj.name}.${prop}\` is not known` };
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

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod", "ClassPrivateMethod"]);
const SKIP_KEYS = new Set(["loc", "extra", "leadingComments", "trailingComments", "innerComments", "tokens"]);

/** `return` arguments of a function body, not descending into nested functions or classes. */
function returnsOf(fn: Node): (Node | null)[] {
  if (fn.body.type !== "BlockStatement") return [fn.body];
  const out: (Node | null)[] = [];
  const visit = (node: Node) => {
    if (node.type === "ReturnStatement") out.push(node.argument ?? null);
    for (const key of Object.keys(node)) {
      if (SKIP_KEYS.has(key)) continue;
      const v = node[key];
      for (const child of Array.isArray(v) ? v : [v]) {
        if (!child || typeof child.type !== "string") continue;
        if (FUNCTIONS.has(child.type) || child.type === "ClassDeclaration" || child.type === "ClassExpression") continue;
        visit(child);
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
    default:
      return false;
  }
}

/** Identifiers written by an assignment target (`x = ...`, `[x, y] = ...`, `x++`, `for (x of ...)`). */
function assignedIds(target: Node | null | undefined, out: Node[] = []): Node[] {
  if (!target) return out;
  const t = unwrapTs(target);
  switch (t.type) {
    case "Identifier":
      out.push(t);
      break;
    case "ObjectPattern":
      for (const p of t.properties as Node[]) assignedIds(p.type === "RestElement" ? p.argument : p.value, out);
      break;
    case "ArrayPattern":
      for (const el of t.elements as (Node | null)[]) assignedIds(el, out);
      break;
    case "AssignmentPattern":
      assignedIds(t.left, out);
      break;
    case "RestElement":
      assignedIds(t.argument, out);
      break;
  }
  return out;
}

/** Record every binding that is written after its declaration, or declared more than once. */
function markMutable(program: Node, scope: ScopeIndex): void {
  for (const d of scope.redeclared()) scope.mutable.add(d);
  const visit = (node: Node) => {
    const written =
      node.type === "AssignmentExpression"
        ? assignedIds(node.left)
        : node.type === "UpdateExpression"
          ? assignedIds(node.argument)
          : (node.type === "ForInStatement" || node.type === "ForOfStatement") && node.left.type !== "VariableDeclaration"
            ? assignedIds(node.left)
            : [];
    for (const id of written) {
      const b = scope.resolve(id.name, id.start);
      if (b) scope.mutable.add(b.declStart);
    }
    // Writes to a property: `x.a = ...`, `x.a.b++`, `delete x.a`, `Object.assign(x, ...)`, `Object.defineProperty(x, ...)`.
    const target =
      node.type === "AssignmentExpression"
        ? node.left
        : node.type === "UpdateExpression" || (node.type === "UnaryExpression" && node.operator === "delete")
          ? node.argument
          : node.type === "CallExpression" &&
              node.callee?.type === "MemberExpression" &&
              node.callee.object?.type === "Identifier" &&
              node.callee.object.name === "Object" &&
              scope.resolve("Object", node.callee.object.start) === null
            ? node.arguments[0]
            : null;
    let root = target ? unwrapTs(target) : null;
    const isMember = root?.type === "MemberExpression";
    while (root?.type === "MemberExpression") root = unwrapTs(root.object);
    if (root?.type === "Identifier" && (isMember || node.type === "CallExpression")) {
      const b = scope.resolve(root.name, root.start);
      if (b) scope.memberWritten.add(b.declStart);
    }
    for (const key of Object.keys(node)) {
      if (SKIP_KEYS.has(key)) continue;
      const v = node[key];
      for (const child of Array.isArray(v) ? v : [v]) if (child && typeof child.type === "string") visit(child);
    }
  };
  visit(program);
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

export function collectFacts(
  program: Node,
  scope: ScopeIndex,
  file: string,
  isRuntimeIdentify: (callee: Node) => boolean,
): FileFacts {
  const facts: FileFacts = {
    file,
    classes: new Map(),
    factories: new Map(),
    exports: new Map(),
    starExports: [],
    mutable: scope.mutable,
    members: new Map(),
    memberWritten: scope.memberWritten,
  };
  markMutable(program, scope);

  const classFact = (cls: Node, name: string): ClassFact => {
    const sup = cls.superClass ? unwrapTs(cls.superClass) : null;
    let superRef: Ref | null = null;
    if (sup) {
      superRef =
        sup.type === "Identifier"
          ? refOf(sup, scope, file)
          : { t: "unknown", reason: "its superclass is not a plain name" };
    }
    const ctor = (cls.body.body as Node[]).find((m) => m.type === "ClassMethod" && m.kind === "constructor");
    const constructorReturns = ctor ? returnsOf(ctor).some((arg) => arg !== null) : false;
    return { name, superRef, constructorReturns };
  };

  const factoryFact = (fn: Node, name: string): FactoryFact | null => {
    if (fn.async || fn.generator) return null;
    const returns: Produced[] = returnsOf(fn).map((arg) => {
      const e = arg ? unwrapTs(arg) : null;
      if (!e) return { how: "other" };
      if (e.type === "NewExpression" || e.type === "CallExpression") {
        if (e.type === "CallExpression" && isRuntimeIdentify(e.callee)) return { how: "identify" };
        const ref = calleeRef(e.callee, scope, file);
        if (!ref) return { how: "other" };
        const how = e.type === "NewExpression" ? "new" : "call";
        return { how, ref, name: calleeName(e.callee) };
      }
      return { how: "other" };
    });
    const fallsThrough = fn.body.type === "BlockStatement" && !terminates(fn.body);
    return returns.length > 0 ? { name, returns, fallsThrough } : null;
  };

  /** `Object.freeze({...})` and `{...} as const` are read as the object literal itself. */
  const objectLiteral = (node: Node): Node | null => {
    const n = unwrapTs(node);
    if (n.type === "ObjectExpression") return n;
    if (
      n.type === "CallExpression" && n.arguments.length === 1 && n.callee.type === "MemberExpression" &&
      n.callee.object.type === "Identifier" && n.callee.object.name === "Object" && propName(n.callee) === "freeze" &&
      scope.resolve("Object", n.callee.object.start) === null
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

  const declare = (decl: number, node: Node, name: string) => {
    if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
      facts.classes.set(decl, classFact(node, name));
      // Static members: `Errors.notFound()`.
      const table = new Map<string, Ref>();
      for (const m of node.body.body as Node[]) {
        if (!m.static || m.computed) continue;
        const key = keyOf(m.key);
        if (key === null) continue;
        if (m.type === "ClassMethod" && m.kind === "method") {
          declare(m.start, m, key);
          table.set(key, { t: "local", file, decl: m.start });
        } else if (m.type === "ClassProperty" && m.value) table.set(key, memberValue(m.value, key));
        else table.set(key, { t: "unknown", reason: `\`${name}.${key}\` is not a plain method or value` });
      }
      facts.members.set(decl, table);
      return;
    }
    if (
      node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression" ||
      node.type === "ObjectMethod" || node.type === "ClassMethod"
    ) {
      const f = factoryFact(node, name);
      if (f) facts.factories.set(decl, f);
      return;
    }
    const obj = objectLiteral(node);
    if (obj) {
      const table = new Map<string, Ref>();
      for (const p of obj.properties as Node[]) {
        // A spread can add or replace any property, so nothing in this object can be trusted.
        if (p.type === "SpreadElement") return;
        const key = p.computed ? (unwrapTs(p.key).type === "StringLiteral" ? unwrapTs(p.key).value : null) : keyOf(p.key);
        if (key === null) return;
        if (p.type === "ObjectMethod" && p.kind === "method") {
          declare(p.start, p, key);
          table.set(key, { t: "local", file, decl: p.start });
        } else if (p.type === "ObjectProperty") table.set(key, memberValue(p.value, key));
        else table.set(key, { t: "unknown", reason: `\`${key}\` is a getter or setter` });
      }
      facts.members.set(decl, table);
    }
  };

  const visitDecl = (node: Node, ancestorIsExport: boolean) => {
    if ((node.type === "ClassDeclaration" || node.type === "FunctionDeclaration") && node.id) {
      declare(node.id.start, node, node.id.name);
      if (ancestorIsExport) facts.exports.set(node.id.name, { t: "local", file, decl: node.id.start });
    } else if (node.type === "VariableDeclaration") {
      for (const d of node.declarations as Node[]) {
        if (d.id?.type !== "Identifier" || !d.init) continue;
        const init = unwrapTs(d.init);
        // Only `const` bindings are trusted not to be reassigned.
        if (node.kind !== "const") continue;
        declare(d.id.start, init, d.id.name);
        if (init.type === "ClassExpression" && init.id) declare(init.id.start, init, init.id.name);
        if (ancestorIsExport) facts.exports.set(d.id.name, { t: "local", file, decl: d.id.start });
      }
    }
  };

  // Declarations anywhere in the file (classes and factories may be nested in modules or blocks).
  const walkAll = (node: Node, parent: Node | null) => {
    if (node.type === "ClassDeclaration" || node.type === "FunctionDeclaration" || node.type === "VariableDeclaration") {
      visitDecl(node, parent?.type === "ExportNamedDeclaration");
    }
    if (node.type === "ClassExpression" && node.id && parent?.type !== "VariableDeclarator") declare(node.id.start, node, node.id.name);
    for (const key of Object.keys(node)) {
      if (SKIP_KEYS.has(key)) continue;
      const v = node[key];
      for (const child of Array.isArray(v) ? v : [v]) if (child && typeof child.type === "string") walkAll(child, node);
    }
  };
  walkAll(program, null);

  // Module exports.
  for (const stmt of program.body as Node[]) {
    if (stmt.type === "ExportNamedDeclaration" && stmt.exportKind !== "type") {
      const source = stmt.source?.value as string | undefined;
      for (const spec of (stmt.specifiers ?? []) as Node[]) {
        if (spec.type !== "ExportSpecifier" || spec.exportKind === "type") continue;
        const exported = (spec.exported.name ?? spec.exported.value) as string;
        const local = (spec.local.name ?? spec.local.value) as string;
        facts.exports.set(exported, source !== undefined ? { t: "import", file, source, imported: local } : refOf(spec.local, scope, file));
      }
    } else if (stmt.type === "ExportAllDeclaration" && stmt.exportKind !== "type" && !stmt.exported) {
      facts.starExports.push(stmt.source.value as string);
    } else if (stmt.type === "ExportDefaultDeclaration") {
      const d = unwrapTs(stmt.declaration);
      if (d.type === "Identifier") facts.exports.set("default", refOf(d, scope, file));
      else if (d.id) facts.exports.set("default", { t: "local", file, decl: d.id.start });
      else {
        declare(d.start, d, "default");
        facts.exports.set("default", { t: "local", file, decl: d.start });
      }
    } else if (stmt.type === "ExpressionStatement") {
      // CommonJS: module.exports = { A, B: C }, exports.A = A, module.exports.A = A.
      const e = stmt.expression;
      if (e.type !== "AssignmentExpression" || e.operator !== "=") continue;
      const isModuleExports = (n: Node) =>
        n.type === "MemberExpression" && !n.computed && n.object.type === "Identifier" && n.object.name === "module" &&
        n.property.name === "exports" && scope.resolve("module", n.object.start) === null;
      const isExports = (n: Node) => n.type === "Identifier" && n.name === "exports" && scope.resolve("exports", n.start) === null;
      const right = unwrapTs(e.right);
      if (isModuleExports(e.left) && right.type === "ObjectExpression") {
        for (const p of right.properties as Node[]) {
          if (p.type !== "ObjectProperty" || p.computed || p.key.type !== "Identifier" || p.value.type !== "Identifier") continue;
          facts.exports.set(p.key.name, refOf(p.value, scope, file));
        }
      } else if (
        e.left.type === "MemberExpression" && !e.left.computed && e.left.property.type === "Identifier" &&
        (isExports(e.left.object) || isModuleExports(e.left.object))
      ) {
        if (facts.exports.has(e.left.property.name)) {
          facts.exports.set(e.left.property.name, { t: "unknown", reason: `export "${e.left.property.name}" is assigned more than once` });
        } else if (right.type === "Identifier") facts.exports.set(e.left.property.name, refOf(right, scope, file));
        else if (right.type === "ClassExpression" || right.type === "FunctionExpression" || right.type === "ArrowFunctionExpression") {
          declare(right.start, right, e.left.property.name);
          facts.exports.set(e.left.property.name, { t: "local", file, decl: right.start });
        }
      }
    }
  }
  return facts;
}

const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

export type Resolution =
  | { ok: true; kind: string | null }
  /** A factory whose results are already wrapped in identify(): nothing to do at call sites. */
  | { ok: false; identified: true }
  | { ok: false; identified?: false; reason: string };

/** Resolves error classes and factories across the scanned files of a project. */
export class ErrorIndex {
  constructor(private readonly files: Map<string, FileFacts>) {}

  /** A copy of this index with one file's facts replaced. */
  with(facts: FileFacts): ErrorIndex {
    const files = new Map(this.files);
    files.set(facts.file, facts);
    return new ErrorIndex(files);
  }

  /** Resolve a relative module specifier to a scanned file, or null. */
  resolveModule(from: string, source: string): string | null {
    if (!source.startsWith("./") && !source.startsWith("../")) return null;
    const base = posix.normalize(posix.join(posix.dirname(from), source));
    const stem = base.replace(/\.(m|c)?jsx?$/, "");
    const candidates = [base, ...EXTENSIONS.map((e) => stem + e), ...EXTENSIONS.map((e) => `${base}/index${e}`)];
    return candidates.find((c) => this.files.has(c)) ?? null;
  }

  /** Follow imports, re-exports and object properties to a declaration or a global. */
  private deref(ref: Ref, seen = new Set<string>()): Exclude<Ref, { t: "import" } | { t: "member" }> {
    if (ref.t === "member") return this.derefMember(ref, seen);
    if (ref.t !== "import") return ref;
    if (ref.imported === "*") return { t: "unknown", reason: "it is accessed through a namespace import" };
    const key = `${ref.file}\0${ref.source}\0${ref.imported}`;
    if (seen.has(key)) return { t: "unknown", reason: "its imports form a cycle" };
    seen.add(key);
    const target = this.resolveModule(ref.file, ref.source);
    if (!target) {
      const relative = ref.source.startsWith("./") || ref.source.startsWith("../");
      return {
        t: "unknown",
        reason: relative
          ? `it is imported from "${ref.source}", which is not a scanned file`
          : `it is imported from "${ref.source}", which Callsign does not analyze`,
      };
    }
    const facts = this.files.get(target)!;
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

  private derefMember(ref: Extract<Ref, { t: "member" }>, seen: Set<string>): Exclude<Ref, { t: "import" } | { t: "member" }> {
    // `import * as errors from "./errors"`: `errors.notFound` is that module's export.
    if (ref.base.t === "import" && ref.base.imported === "*") {
      return this.deref({ ...ref.base, imported: ref.prop }, seen);
    }
    const base = this.deref(ref.base, seen);
    if (base.t === "unknown") return base;
    if (base.t === "global") return { t: "unknown", reason: `\`${base.name}\` is not declared in scanned source` };
    const facts = this.files.get(base.file);
    const table = facts?.members.get(base.decl);
    if (!facts || !table) return { t: "unknown", reason: `\`.${ref.prop}\` is read from a value that is not an object literal or class Callsign can follow` };
    if (facts.mutable.has(base.decl) || facts.memberWritten.has(base.decl)) {
      return { t: "unknown", reason: `the object holding \`${ref.prop}\` is modified in ${base.file}, so its value here is not known` };
    }
    const value = table.get(ref.prop);
    if (!value) return { t: "unknown", reason: `the object has no property \`${ref.prop}\` that Callsign can follow` };
    return this.deref(value, seen);
  }

  /** Whether `new <ref>()` creates an error; kind is the class name. */
  constructs(ref: Ref, seen = new Set<string>()): Resolution {
    const r = this.deref(ref);
    if (r.t === "unknown") return { ok: false, reason: r.reason };
    if (r.t === "global") {
      return SUPPORTED_CONSTRUCTORS.has(r.name)
        ? { ok: true, kind: r.name }
        : { ok: false, reason: `\`${r.name}\` is not a known error class` };
    }
    const key = `${r.file}\0${r.decl}`;
    if (seen.has(key)) return { ok: false, reason: "its class hierarchy is circular" };
    seen.add(key);
    const facts = this.files.get(r.file);
    const cls = facts?.classes.get(r.decl);
    if (cls && facts!.mutable.has(r.decl)) {
      return { ok: false, reason: `\`${cls.name}\` is reassigned or declared more than once, so its value here is not known` };
    }
    if (!cls) return { ok: false, reason: "it is not a class declaration Callsign can follow" };
    if (!cls.superRef) return { ok: false, reason: `class \`${cls.name}\` does not extend Error` };
    if (cls.constructorReturns) {
      return { ok: false, reason: `the constructor of \`${cls.name}\` returns a value, which may replace the new error` };
    }
    const sup = this.constructs(cls.superRef, seen);
    if (sup.ok) return { ok: true, kind: cls.name };
    return { ok: false, reason: `class \`${cls.name}\` is not known to extend Error: ${"reason" in sup ? sup.reason : ""}` };
  }

  /** Whether `<ref>(...)` returns a new error: a built-in called without `new`, or an error factory. */
  creates(ref: Ref, seen = new Set<string>()): Resolution {
    const r = this.deref(ref);
    if (r.t === "unknown") return { ok: false, reason: r.reason };
    if (r.t === "global") {
      return SUPPORTED_CONSTRUCTORS.has(r.name)
        ? { ok: true, kind: r.name }
        : { ok: false, reason: `\`${r.name}\` is not a known error factory` };
    }
    const key = `${r.file}\0${r.decl}`;
    if (seen.has(key)) return { ok: false, reason: "the factory is recursive" };
    seen.add(key);
    const facts = this.files.get(r.file);
    const fact = facts?.factories.get(r.decl);
    if (!fact) return { ok: false, reason: "it is not a function Callsign recognizes as an error factory" };
    if (facts!.mutable.has(r.decl)) {
      return { ok: false, reason: `\`${fact.name}\` is reassigned or declared more than once, so the function called here is not known` };
    }
    if (fact.returns.every((p) => p.how === "identify") && !fact.fallsThrough) return { ok: false, identified: true };
    if (fact.fallsThrough) {
      return { ok: false, reason: `\`${fact.name}\` can finish without a \`return\`, so it may return undefined` };
    }
    const kinds = new Set<string | null>();
    for (const p of fact.returns) {
      if (p.how !== "new" && p.how !== "call") {
        return { ok: false, reason: `\`${fact.name}\` does not return a new error from every \`return\`` };
      }
      const res = p.how === "new" ? this.constructs(p.ref) : this.creates(p.ref, seen);
      if (!res.ok) {
        const why = "reason" in res ? `is ambiguous: ${res.reason}` : "is already identified";
        return { ok: false, reason: `\`${fact.name}\` returns \`${p.name}(...)\`, which ${why}` };
      }
      kinds.add(res.kind);
    }
    return { ok: true, kind: kinds.size === 1 ? [...kinds][0]! : null };
  }
}
