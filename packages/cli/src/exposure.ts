/**
 * Exposure verification for failure annotations (`// callsign:failure`).
 *
 * A code only helps if it is written where a person can see it. This checks the part static
 * analysis can prove: whether the mark's code is written in the source of the function that holds
 * the mark (in a string, a template, or a same-file constant). It cannot prove that a person sees
 * it, so every finding says `visibility: "unverified"`.
 *
 * Principle: an honest "ambiguous" is better than a wrong definitive answer. Only one finding is
 * ever a `violation`, and it is narrow: the function shows a *retired* code that the registry
 * records for this very failure site (same file and function) and not its current one. A retired
 * code of anything else may be a legitimate historical mapping, so it is only a warning. A
 * reference to another registered code is not an error by itself (an error page may legitimately
 * mention several), and an unknown code is only a warning.
 *
 * Scope: failure annotations only, in the project's source files. Documentation, generated files,
 * dependencies and historical release manifests are never read. Error codes created by `throw`
 * (`identify(...)`) are not covered.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "@babel/parser";
import { forEachChild, unwrapTs, type Node } from "./ast.js";
import type { LoadedConfig } from "./config.js";
import { ancestorsAt, collectMarks, type FailureIntent, type FailureMark } from "./failure-marks.js";
import { loadRegistry, registryPath, type Registry } from "./registry.js";
import { languageOf } from "./languages/catalog.js";
import { type ScanResult, discoverFiles, enclosingSymbol, pluginsFor, RECOVERABLE } from "./scan.js";

export type ExposureStatus =
  /** The mark's own code is written in its function (directly or through a constant in the same file). */
  | "referenced"
  /** No string in the function holds the code. Static analysis cannot see codes built at runtime or kept elsewhere. */
  | "not-referenced"
  /** The function shows an older, retired code of this same failure site and not its current one. The only `violation`. */
  | "stale-reference"
  /** Callsign cannot tell, and says why. */
  | "ambiguous"
  /** The mark has no code yet (run `callsign generate`). */
  | "unassigned";

export type ExposureSeverity = "ok" | "info" | "warning" | "violation";
export type ReferenceKind = "own" | "other-registered" | "retired" | "unknown" | "other-namespace";

export interface ExposureReference {
  code: string;
  kind: ReferenceKind;
  line: number;
  /** `literal`: written in a string or template. `constant`: through a constant declared in the same file. */
  via: "literal" | "constant";
}

export interface ExposureFinding {
  file: string;
  line: number;
  symbol: string | null;
  code: string | null;
  intent: FailureIntent;
  status: ExposureStatus;
  severity: ExposureSeverity;
  /** One plain sentence saying why. */
  reason: string;
  /** Every code-shaped string found in the same function (not in nested functions). */
  references: ExposureReference[];
  /** Always `unverified`: Callsign cannot prove that a person sees a code. */
  visibility: "unverified";
}

export interface ExposureDiagnostic {
  file: string;
  line: number;
  type: "invalid-intent";
  message: string;
}

/** A Next.js `error` or `global-error` file: whether it reads a Callsign code. Report only, never a failure. */
export interface BoundaryFinding {
  file: string;
  kind: "error" | "global-error";
  status: "reads-code" | "does-not-read-code" | "unclear";
  severity: "ok" | "info";
  reason: string;
  /** Always `unverified`: reading a code is not showing it. */
  visibility: "unverified";
}

export interface ExposureSummary {
  failureAnnotations: number;
  byStatus: Record<ExposureStatus, number>;
  byIntent: Record<FailureIntent, number>;
  violations: number;
  warnings: number;
}

export interface ExposureReport {
  summary: ExposureSummary;
  findings: ExposureFinding[];
  /** Next.js error pages (`error.*`, `global-error.*` under `app/`) and whether each reads a code. */
  boundaries: BoundaryFinding[];
  /** Files that could not be read or parsed: the report does not cover them, so it is incomplete. */
  problems: { file: string; message: string }[];
  /** Non-blocking notes about how a mark is written (never an error, never fails `check`). */
  diagnostics: ExposureDiagnostic[];
  scope: "failure-annotations";
}

const FUNCTIONS = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
]);
const TYPE_ONLY_NODES = new Set([
  "TSTypeAliasDeclaration",
  "TSInterfaceDeclaration",
  "TSDeclareFunction",
  "TSDeclareMethod",
]);
const TYPE_ONLY_KEYS = new Set([
  "typeAnnotation",
  "returnType",
  "typeParameters",
  "superTypeParameters",
  "superTypeArguments",
  "typeArguments",
  "implements",
]);
const CODE_IN_TEXT = /(?<![A-Za-z0-9-])([A-Z][A-Z0-9]{1,9}-[0-9A-F]{8})(?![A-Za-z0-9-])/g;
const GENERATED_TAG = /@generated\b/;

const innermostFunction = (path: Node[]): Node | undefined => [...path].reverse().find((n) => FUNCTIONS.has(n.type));

/**
 * Whether the file opens with a header comment carrying the `@generated` tag (as `docs/cli.md`
 * documents). Only the leading comments count: ordinary prose such as "do not edit error codes by
 * hand" never marks a file as generated.
 */
export function isGeneratedFile(source: string): boolean {
  const header = /^(?:\uFEFF|\s|#![^\n]*|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/.exec(source)?.[0] ?? "";
  return GENERATED_TAG.test(header);
}

/** Text of a string literal, template element or JSX text, or null for other nodes. */
function textOf(node: Node): string | null {
  if (node.type === "StringLiteral" || node.type === "JSXText") return node.value as string;
  if (node.type === "TemplateElement") return (node.value.cooked ?? node.value.raw) as string;
  return null;
}

/** `const NAME = "..."` (or a template without expressions) at the top level of the file. */
function moduleConstants(program: Node): Map<string, string> {
  const out = new Map<string, string>();
  const take = (decl: Node | null | undefined): void => {
    if (decl?.type !== "VariableDeclaration" || decl.kind !== "const") return;
    for (const d of decl.declarations as Node[]) {
      if (d.id?.type !== "Identifier" || !d.init) continue;
      const init = unwrapTs(d.init);
      if (init.type === "StringLiteral") out.set(d.id.name, init.value);
      else if (init.type === "TemplateLiteral" && init.expressions.length === 0)
        out.set(d.id.name, init.quasis[0].value.cooked ?? "");
    }
  };
  for (const stmt of program.body as Node[]) take(stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt);
  return out;
}

/**
 * Names declared in `fn` or in a function around it (parameters, variables, catch parameters, inner
 * functions and classes): an identifier with one of these names may not be the module constant, so
 * it is not resolved. This over-approximates on purpose; the cost is an honest "not referenced".
 */
function localNames(fn: Node): Set<string> {
  const names = new Set<string>();
  const add = (p: Node | null | undefined): void => {
    if (!p) return;
    if (p.type === "Identifier") names.add(p.name);
    else if (p.type === "ObjectPattern")
      for (const prop of p.properties as Node[]) add(prop.type === "RestElement" ? prop.argument : prop.value);
    else if (p.type === "ArrayPattern") for (const el of p.elements as (Node | null)[]) add(el);
    else if (p.type === "AssignmentPattern") add(p.left);
    else if (p.type === "RestElement") add(p.argument);
  };
  for (const p of (fn.params ?? []) as Node[]) add(p);
  const visit = (n: Node): void => {
    if (n.type === "VariableDeclarator") add(n.id);
    else if (n.type === "CatchClause") add(n.param);
    else if ((n.type === "FunctionDeclaration" || n.type === "ClassDeclaration") && n.id) add(n.id);
    else if (n !== fn && FUNCTIONS.has(n.type)) for (const p of (n.params ?? []) as Node[]) add(p);
    forEachChild(n, visit);
  };
  forEachChild(fn, visit);
  return names;
}

interface Found {
  code: string;
  line: number;
  via: "literal" | "constant";
  nested: boolean;
}

/** Code-shaped strings in `fn`, split into the function's own code and its nested functions. */
function codesIn(fn: Node, consts: Map<string, string>, enclosing: Node[]): Found[] {
  const found: Found[] = [];
  const locals = new Set<string>();
  for (const f of [fn, ...enclosing]) for (const name of localNames(f)) locals.add(name);
  const scan = (text: string, line: number, via: Found["via"], nested: boolean): void => {
    for (const m of text.matchAll(CODE_IN_TEXT)) found.push({ code: m[1]!, line, via, nested });
  };
  const visit = (n: Node, nested: boolean, parent: Node | null, key: string | null): void => {
    if (TYPE_ONLY_NODES.has(n.type)) return;
    const t = textOf(n);
    if (t !== null) scan(t, n.loc.start.line, "literal", nested);
    else if (n.type === "Identifier" && consts.has(n.name) && !locals.has(n.name)) {
      // A reference, not a declaration, property name or member name.
      const isKey =
        parent &&
        (((parent.type === "ObjectProperty" ||
          parent.type === "ClassProperty" ||
          parent.type === "ObjectMethod" ||
          parent.type === "ClassMethod") &&
          key === "key" &&
          !parent.computed) ||
          ((parent.type === "MemberExpression" || parent.type === "OptionalMemberExpression") &&
            key === "property" &&
            !parent.computed));
      if (!isKey) scan(consts.get(n.name)!, n.loc.start.line, "constant", nested);
    }
    const entering = n !== fn && FUNCTIONS.has(n.type);
    for (const k of Object.keys(n)) {
      if (k === "loc" || k === "extra" || k.endsWith("Comments") || k === "tokens" || TYPE_ONLY_KEYS.has(k)) continue;
      const v = n[k];
      for (const c of Array.isArray(v) ? v : [v])
        if (c && typeof c === "object" && typeof c.type === "string") visit(c as Node, nested || entering, n, k);
    }
  };
  visit(fn, false, null, null);
  return found;
}

function kindOf(code: string, own: string, registry: Registry | null, namespace: string): ReferenceKind {
  if (code === own) return "own";
  if (!code.startsWith(`${namespace}-`)) return "other-namespace";
  const entry = registry?.errors[code];
  if (!entry) return "unknown";
  return entry.status === "retired" ? "retired" : "other-registered";
}

/** Findings for the marks of one parsed file. */
export function analyzeSource(
  file: string,
  source: string,
  registry: Registry | null,
  namespace: string,
): { findings: ExposureFinding[]; diagnostics: ExposureDiagnostic[] } {
  const ast = parse(source, {
    sourceType: "unambiguous",
    plugins: pluginsFor(file),
    errorRecovery: true,
  }) as unknown as { program: Node; errors?: { reasonCode?: string }[]; comments?: Node[] };
  const fatal = (ast.errors ?? []).find((e) => !RECOVERABLE.has(e.reasonCode ?? ""));
  if (fatal) throw fatal;
  const marks: FailureMark[] = collectMarks((ast.comments ?? []) as never, source);
  if (marks.length === 0) return { findings: [], diagnostics: [] };
  const consts = moduleConstants(ast.program);

  const fnOf = new Map<FailureMark, Node | undefined>();
  for (const m of marks) fnOf.set(m, innermostFunction(ancestorsAt(ast.program, m.anchor)));

  const findings: ExposureFinding[] = [];
  const diagnostics: ExposureDiagnostic[] = [];
  for (const m of marks) {
    if (m.invalidIntent !== null) {
      diagnostics.push({
        file,
        line: m.line,
        type: "invalid-intent",
        message: `${m.invalidIntent} is not a known intent, so it is read as part of the label and the mark counts as unspecified; use [user-facing] or [internal]`,
      });
    }
    const fn = fnOf.get(m);
    const path = ancestorsAt(ast.program, m.anchor);
    const base = {
      file,
      line: m.line,
      symbol: enclosingSymbol(path),
      code: m.code,
      intent: m.intent,
      visibility: "unverified" as const,
    };
    const done = (
      status: ExposureStatus,
      severity: ExposureSeverity,
      reason: string,
      references: ExposureReference[] = [],
    ): void => {
      findings.push({ ...base, status, severity, reason, references });
    };
    if (m.code === null) {
      done("unassigned", "info", "the mark has no code yet; run `callsign generate`");
      continue;
    }
    if (!fn) {
      done("ambiguous", "warning", "the mark is not inside a function, so there is no place to look for its code");
      continue;
    }
    const sameFunction = marks.filter((o) => fnOf.get(o) === fn);
    const found = codesIn(
      fn,
      consts,
      path.filter((n) => FUNCTIONS.has(n.type) && n !== fn),
    );
    const direct = found.filter((f) => !f.nested);
    const references: ExposureReference[] = direct.map((f) => ({
      code: f.code,
      kind: kindOf(f.code, m.code!, registry, namespace),
      line: f.line,
      via: f.via,
    }));
    const has = (k: ReferenceKind): boolean => references.some((r) => r.kind === k);
    const ownNested = found.some((f) => f.nested && f.code === m.code);

    if (sameFunction.length > 1) {
      done(
        "ambiguous",
        "warning",
        `the function holds ${sameFunction.length} failure marks, so it is unclear which one a code in it belongs to`,
        references,
      );
    } else if (has("own")) {
      const extra = has("retired")
        ? "; it also mentions a retired code, which may be a deliberate legacy mapping"
        : has("unknown")
          ? "; it also mentions a code that is not in the registry"
          : "";
      done("referenced", extra ? "warning" : "ok", `the code is written in this function${extra}`, references);
    } else if (ownNested) {
      done(
        "ambiguous",
        "warning",
        "the code appears only inside a nested function, so it is unclear whether it is shown for this failure",
        references,
      );
    } else if (has("retired")) {
      // Only proof that the retired code belonged to this very failure site counts as a violation.
      // Otherwise it may be a legitimate historical mapping, comparison or recovery path.
      const predecessor =
        base.symbol !== null &&
        references.some((r) => {
          const e = r.kind === "retired" ? registry?.errors[r.code] : undefined;
          return e !== undefined && e.type === "failure-site" && e.file === file && e.symbol === base.symbol;
        });
      if (predecessor)
        done(
          "stale-reference",
          "violation",
          "the function shows an older, retired code of this same failure and not its current code",
          references,
        );
      else
        done(
          "ambiguous",
          "warning",
          "the function shows a retired code and not its own: it may be a deliberate historical mapping, so Callsign does not call it wrong",
          references,
        );
    } else if (has("other-registered")) {
      done(
        "ambiguous",
        "warning",
        "the function shows another registered code and not its own: this may be a copy-paste mistake or a deliberate reference",
        references,
      );
    } else {
      const unknown = has("unknown")
        ? "; it mentions a code that is not in the registry (a warning, not a failure)"
        : "";
      const sev: ExposureSeverity =
        has("unknown") || m.intent === "user-facing" ? "warning" : m.intent === "internal" ? "ok" : "info";
      const why =
        m.intent === "internal"
          ? "marked internal: the code is not expected to be shown"
          : m.intent === "user-facing"
            ? "marked user-facing, but no string in the function holds the code (it may be built at runtime or kept in another file)"
            : "no string in the function holds the code (it may be built at runtime or kept in another file)";
      done("not-referenced", sev, `${why}${unknown}`, references);
    }
  }
  return { findings, diagnostics };
}

const BOUNDARY_FILE = /(?:^|\/)app\/(?:.*\/)?(error|global-error)\.(?:[cm]?[jt]sx?)$/;
const RUNTIME_SOURCES = new Set(["@callsign/runtime", "@callsign/runtime/next", "@callsign/runtime/next/client"]);
const READERS = new Set(["readErrorReport", "parseErrorDigest", "findErrorCode", "getErrorCode"]);

/**
 * Whether a Next.js error page reads a Callsign code from the error it receives. Conservative: it
 * counts only a real call to a reader imported from the runtime. A comment, a string, an unused
 * import, a namespace import or a `require` is never taken as reading; and when the file cannot be
 * parsed, or reaches the runtime in a way this cannot follow, the answer is `unclear`. It cannot tell
 * whether the code is shown: reading is not showing.
 */
function analyzeBoundary(file: string, source: string): BoundaryFinding | null {
  const kind = BOUNDARY_FILE.exec(file)?.[1] as BoundaryFinding["kind"] | undefined;
  if (!kind) return null;
  const base = { file, kind, visibility: "unverified" as const };
  const unclear = (why: string): BoundaryFinding => ({
    ...base,
    status: "unclear",
    severity: "info",
    reason: `Callsign cannot tell whether this error page reads a code: ${why}`,
  });
  let program: Node;
  try {
    const ast = parse(source, {
      sourceType: "unambiguous",
      plugins: pluginsFor(file),
      errorRecovery: true,
    }) as unknown as { program: Node; errors?: { reasonCode?: string }[] };
    if ((ast.errors ?? []).some((e) => !RECOVERABLE.has(e.reasonCode ?? "")))
      return unclear("the file could not be parsed");
    program = ast.program;
  } catch {
    return unclear("the file could not be parsed");
  }
  const locals = new Set<string>();
  let followable = true;
  for (const stmt of program.body as Node[]) {
    if (stmt.type !== "ImportDeclaration" || !RUNTIME_SOURCES.has(stmt.source?.value)) continue;
    for (const spec of stmt.specifiers as Node[]) {
      if (spec.type === "ImportNamespaceSpecifier") followable = false;
      else if (spec.type === "ImportSpecifier") {
        const imported = (spec.imported?.name ?? spec.imported?.value) as string;
        if (READERS.has(imported)) locals.add(spec.local.name);
      }
    }
  }
  let called = false;
  const visit = (n: Node): void => {
    if (n.type === "ImportDeclaration") return;
    if (n.type === "CallExpression" && n.callee?.type === "Identifier" && locals.has(n.callee.name)) called = true;
    if (
      n.type === "CallExpression" &&
      n.callee?.type === "Identifier" &&
      n.callee.name === "require" &&
      /@callsign\/runtime/.test(String(n.arguments?.[0]?.value ?? ""))
    )
      followable = false;
    forEachChild(n, visit);
  };
  visit(program);
  if (called) {
    return {
      ...base,
      status: "reads-code",
      severity: "ok",
      reason:
        "this error page calls a Callsign reader on the error; whether it shows the result to a person is not checked",
    };
  }
  if (!followable)
    return unclear("it reaches the runtime through a namespace import or require, which this check does not follow");
  return {
    ...base,
    status: "does-not-read-code",
    severity: "info",
    reason:
      "this error page does not call a Callsign reader (readErrorReport from @callsign/runtime/next/client), so it does not use the code. Next.js's own default page would print the digest. Leave it as it is if that is intended",
  };
}

/**
 * `registry` is the registry the caller has already read (`null` when there is none or it could not
 * be read); when it is left out, the registry is loaded here, and a corrupt one throws `RegistryError`.
 */
export async function exposureReport(
  loaded: LoadedConfig,
  options: { registry?: Registry | null; scan?: ScanResult } = {},
): Promise<ExposureReport> {
  const registry =
    options.registry !== undefined ? options.registry : loadRegistry(registryPath(loaded.root, loaded.config.registry));
  const findings: ExposureFinding[] = [];
  const problems: ExposureReport["problems"] = [];
  const diagnostics: ExposureDiagnostic[] = [];
  const boundaries: BoundaryFinding[] = [];
  // On a partial scan use the standalone path so unreadable files retain their diagnostics.
  const snapshot = options.scan?.problems.length === 0 ? options.scan.files : undefined;
  const inputs = snapshot ?? (await discoverFiles(loaded)).map((file) => ({ file, source: undefined }));
  for (const { file, source: cached } of inputs) {
    // Exposure reads JavaScript's functions and error pages; marks in other languages are only registered.
    if (file.endsWith(".d.ts") || languageOf(file) !== null) continue;
    let source: string;
    try {
      source = cached ?? readFileSync(join(loaded.root, file), "utf8");
    } catch (err) {
      problems.push({ file, message: `Unreadable file: ${(err as Error).message}` });
      continue;
    }
    const boundary = analyzeBoundary(file, source);
    if (boundary) boundaries.push(boundary);
    if (!source.includes("callsign:failure")) continue;
    if (isGeneratedFile(source)) continue;
    try {
      const r = analyzeSource(file, source, registry, loaded.config.namespace);
      findings.push(...r.findings);
      diagnostics.push(...r.diagnostics);
    } catch (err) {
      problems.push({ file, message: `Parse error: ${(err as Error).message}` });
    }
  }
  findings.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
  const byStatus: ExposureSummary["byStatus"] = {
    referenced: 0,
    "not-referenced": 0,
    "stale-reference": 0,
    ambiguous: 0,
    unassigned: 0,
  };
  const byIntent: ExposureSummary["byIntent"] = { "user-facing": 0, internal: 0, unspecified: 0 };
  for (const f of findings) {
    byStatus[f.status]++;
    byIntent[f.intent]++;
  }
  return {
    scope: "failure-annotations",
    summary: {
      failureAnnotations: findings.length,
      byStatus,
      byIntent,
      violations: findings.filter((f) => f.severity === "violation").length,
      warnings: findings.filter((f) => f.severity === "warning").length,
    },
    findings,
    boundaries,
    problems,
    diagnostics,
  };
}
