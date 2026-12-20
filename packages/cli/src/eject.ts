/**
 * `callsign eject`: reverse `callsign generate` and `callsign setup` across JavaScript/TypeScript
 * and all seven native languages (Python, Go, Java, Kotlin, C#, PHP, Ruby), plus monorepo workspaces.
 *
 * Every source edit is verified to parse cleanly and leave zero remaining `identify` calls before
 * writing via `atomicWrite`. Package manager uninstall commands are printed, never run automatically.
 */
import { parse } from "@babel/parser";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { forEachChild, staticString, unwrapTs, type Node } from "./ast.js";
import { atomicWrite } from "./atomic-write.js";
import { isInsideRoot, isSymlink } from "./boundary.js";
import { isDirectory, readTextFile } from "./ci-coverage.js";
import { CONFIG_FILE, RUNTIME_MODULE, type LoadedConfig } from "./config.js";
import { AGENTS_HEADING } from "./doctor.js";
import { collectMarks } from "./failure-marks.js";
import { languageById, languageOf, type LanguageSpec } from "./languages/catalog.js";
import { lex, type LexComment, type Lexed } from "./languages/lexer.js";
import { csharp, java, kotlin, php } from "./languages/native/cfamily.js";
import type { IdentifyCall, NativeDetector } from "./languages/native/common.js";
import { go } from "./languages/native/go.js";
import { python } from "./languages/native/python.js";
import { ruby } from "./languages/native/ruby.js";
import { closeOf, identifiersIn } from "./languages/text.js";
import { safeUnlinkSync } from "./platform.js";
import { detectCliRunner, readPackageJson, type PackageJson } from "./runner.js";
import { pluginsFor, scanProject, scanSource, type ScanProblem } from "./scan.js";
import { collectBindings, isRuntimeSource, ScopeIndex } from "./scope.js";
import { toPosix } from "./util.js";
import { describeProject, fromRoot, runInWorkspace, type LoadedProject } from "./workspace-run.js";

export interface EjectOptions {
  dryRun?: boolean;
  keepArtifacts?: boolean;
  removeComments?: boolean;
}

export interface EjectFileEdit {
  file: string;
  language: string;
  unwrapped: number;
  importsRemoved: number;
  importsPruned: number;
  commentsRemoved: number;
  codesStripped: number;
}

export interface EjectArtifact {
  path: string;
  kind: "config" | "directory" | "registry" | "baseline" | "workflow" | "agents";
  action: "removed" | "updated";
}

export interface ManualFollowUp {
  kind: "runtime-helper" | "workflow" | "comments" | "package" | "other";
  file: string | null;
  message: string;
  command?: string;
}

export interface EjectResult {
  ok: boolean;
  dryRun: boolean;
  filesChanged: string[];
  edits: EjectFileEdit[];
  unwrapped: number;
  importsRemoved: number;
  importsPruned: number;
  commentsRemoved: number;
  codesStripped: number;
  artifacts: EjectArtifact[];
  manualFollowUps: ManualFollowUp[];
  uninstallCommands: string[];
  skipped: { file: string; reason: string }[];
  problems: ScanProblem[];
}

export interface WorkspaceEjectResult {
  ok: boolean;
  dryRun: boolean;
  workspaces: ({ dir: string; name: string | null; namespace: string } & EjectResult)[];
  rootArtifacts: EjectArtifact[];
  manualFollowUps: ManualFollowUp[];
  uninstallCommands: string[];
  summary: {
    projects: number;
    filesChanged: number;
    unwrapped: number;
    importsRemoved: number;
    importsPruned: number;
    artifactsRemoved: number;
    artifactsUpdated: number;
  };
}

interface TextEdit {
  start: number;
  end: number;
  text: string;
}

interface FileEjectOutcome {
  changed: boolean;
  text: string;
  unwrapped: number;
  importsRemoved: number;
  importsPruned: number;
  commentsRemoved: number;
  codesStripped: number;
  followUps: ManualFollowUp[];
}

const DETECTORS: Record<string, NativeDetector> = { python, go, java, kotlin, csharp, php, ruby };
const GO_MODULE = "github.com/EvanGribar/Callsign/runtimes/go/callsign";
const JVM_PACKAGE = "io.github.evangribar.callsign";
const DOTNET_NAMESPACE = "CallsignRuntime";
const CLI_PACKAGE = "@callsign/cli";

const IGNORE_COMMENT = /^\s*\*?\s*callsign-ignore\b/;
const TRACK_COMMENT = /^\s*\*?\s*callsign-track\b/;

// Matches scan.ts RECOVERABLE set so eject accepts the same JS/TS files scan does.
const RECOVERABLE = new Set([
  "ParamDupe",
  "IllegalReturn",
  "IllegalBreakContinue",
  "MissingSemicolon",
  "StrictOctalLiteral",
  "StrictDelete",
  "StrictEvalArguments",
  "StrictFunction",
  "StrictWith",
  "VarRedeclaration",
  "InvalidEscapedReservedWord",
  "UnexpectedTokenUnaryExponentiation",
  "UnsupportedMetaProperty",
  "DeclarationMissingInitializer",
  "InvalidPropertyBindingPattern",
  "ModuleExportUndefined",
  "ImportMetaOutsideModule",
  "AwaitBindingIdentifier",
  "YieldBindingIdentifier",
]);

function parseJsAst(file: string, source: string): { program: Node; comments: Node[] } {
  const ast = parse(source, {
    sourceType: "unambiguous",
    plugins: pluginsFor(file),
    errorRecovery: true,
  }) as unknown as { program: Node; errors?: { reasonCode?: string }[]; comments?: Node[] };
  const fatal = (ast.errors ?? []).find((e) => !RECOVERABLE.has(e.reasonCode ?? ""));
  if (fatal) throw fatal;
  return { program: ast.program, comments: ast.comments ?? [] };
}

function isAnyCallsignRuntimeModule(source: unknown): source is string {
  return typeof source === "string" && (source === RUNTIME_MODULE || source.startsWith(`${RUNTIME_MODULE}/`));
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Apply non-overlapping text edits from end to start so earlier offsets remain valid. */
function applyEdits(source: string, edits: TextEdit[]): string {
  if (edits.length === 0) return source;
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let out = source;
  let lastStart = Infinity;
  for (const e of sorted) {
    if (e.end > lastStart) continue;
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
    lastStart = e.start;
  }
  return out;
}

/** Expand a statement span [start, end) to cover its whole line (and trailing newline) if it is alone on its line(s). */
function wholeLineDeletion(source: string, start: number, end: number): TextEdit {
  let s = start;
  while (s > 0 && (source[s - 1] === " " || source[s - 1] === "\t")) s--;
  const atLineStart = s === 0 || source[s - 1] === "\n";

  let e = end;
  while (e < source.length && (source[e] === " " || source[e] === "\t")) e++;
  let hasNewline = false;
  if (source[e] === "\r" && source[e + 1] === "\n") {
    e += 2;
    hasNewline = true;
  } else if (source[e] === "\n") {
    e += 1;
    hasNewline = true;
  }
  const atLineEnd = hasNewline || e === source.length;

  if (atLineStart && atLineEnd) {
    // If deleting the very first line(s) leaves a leading blank line right after it, consume one blank line too.
    if (s === 0) {
      if (source[e] === "\r" && source[e + 1] === "\n") e += 2;
      else if (source[e] === "\n") e += 1;
    } else if (!hasNewline && s > 0) {
      // Last line of file with no trailing newline: eat preceding newline so we don't leave a dangling blank line.
      if (source[s - 1] === "\n") {
        s -= 1;
        if (s > 0 && source[s - 1] === "\r") s -= 1;
      }
    }
    return { start: s, end: e, text: "" };
  }
  return { start, end, text: "" };
}

/** Delete a comment cleanly: whole line if standalone, or trailing horizontal space + comment if inline. */
function commentDeletion(source: string, start: number, end: number): TextEdit {
  let s = start;
  while (s > 0 && (source[s - 1] === " " || source[s - 1] === "\t")) s--;
  const atLineStart = s === 0 || source[s - 1] === "\n";

  let e = end;
  while (e < source.length && (source[e] === " " || source[e] === "\t")) e++;
  let hasNewline = false;
  if (source[e] === "\r" && source[e + 1] === "\n") {
    e += 2;
    hasNewline = true;
  } else if (source[e] === "\n") {
    e += 1;
    hasNewline = true;
  }
  const atLineEnd = hasNewline || e === source.length;

  if (atLineStart && atLineEnd) {
    if (!hasNewline && s > 0 && source[s - 1] === "\n") {
      s -= 1;
      if (s > 0 && source[s - 1] === "\r") s -= 1;
    }
    return { start: s, end: e, text: "" };
  }
  // Inline trailing comment: remove leading horizontal spaces before the comment, keep newline.
  if (atLineEnd) {
    let lead = start;
    while (lead > 0 && (source[lead - 1] === " " || source[lead - 1] === "\t")) lead--;
    return { start: lead, end, text: "" };
  }
  // Inline block comment between tokens: remove just the comment.
  return { start, end, text: "" };
}

/** Handle callsign:failure, callsign-ignore, and callsign-track comments for any language. */
function planCommentEdits(
  file: string,
  source: string,
  comments: (Node | LexComment)[],
  removeComments: boolean,
): { edits: TextEdit[]; commentsRemoved: number; codesStripped: number; followUps: ManualFollowUp[] } {
  const edits: TextEdit[] = [];
  const followUps: ManualFollowUp[] = [];
  let commentsRemoved = 0;
  let codesStripped = 0;

  const marks = collectMarks(comments as Node[], source);
  const markStarts = new Set(marks.map((m) => m.start));

  if (removeComments) {
    for (const c of comments) {
      const value = c.value as string;
      if (markStarts.has(c.start) || IGNORE_COMMENT.test(value) || TRACK_COMMENT.test(value)) {
        edits.push(commentDeletion(source, c.start, c.end));
        commentsRemoved++;
      }
    }
    return { edits, commentsRemoved, codesStripped, followUps };
  }

  let remainingMarks = 0;
  for (const m of marks) {
    remainingMarks++;
    if (m.code !== null && m.codeStart !== null && m.codeEnd !== null) {
      // Remove the code and the whitespace immediately preceding it (between marker and code).
      let delStart = m.codeStart;
      while (delStart > m.insertAt && (source[delStart - 1] === " " || source[delStart - 1] === "\t")) {
        delStart--;
      }
      edits.push({ start: delStart, end: m.codeEnd, text: "" });
      codesStripped++;
    }
  }

  let remainingDirectives = 0;
  for (const c of comments) {
    if (markStarts.has(c.start)) continue;
    const value = c.value as string;
    if (IGNORE_COMMENT.test(value) || TRACK_COMMENT.test(value)) remainingDirectives++;
  }

  if (remainingMarks > 0 || remainingDirectives > 0) {
    const parts: string[] = [];
    if (remainingMarks > 0) parts.push(`${remainingMarks} callsign:failure comment${remainingMarks === 1 ? "" : "s"}`);
    if (remainingDirectives > 0) parts.push(`${remainingDirectives} callsign-ignore/track comment${remainingDirectives === 1 ? "" : "s"}`);
    followUps.push({
      kind: "comments",
      file,
      message: `${parts.join(" and ")} left in ${file} (re-run with \`--remove-comments\` to delete them)`,
    });
  }

  return { edits, commentsRemoved, codesStripped, followUps };
}

// ---------------------------------------------------------------- JS / TS ejection

function needsParensWhenUnwrapped(inner: Node, parent: Node | undefined, call: Node): boolean {
  if (!parent) return false;
  const lowPrec =
    inner.type === "ConditionalExpression" ||
    inner.type === "BinaryExpression" ||
    inner.type === "LogicalExpression" ||
    inner.type === "AssignmentExpression" ||
    inner.type === "SequenceExpression" ||
    inner.type === "YieldExpression" ||
    inner.type === "AwaitExpression" ||
    inner.type === "ArrowFunctionExpression";
  if (!lowPrec) return false;
  if (parent.type === "MemberExpression" && parent.object === call) return true;
  if (parent.type === "OptionalMemberExpression" && parent.object === call) return true;
  if (parent.type === "CallExpression" && parent.callee === call) return true;
  if (parent.type === "OptionalCallExpression" && parent.callee === call) return true;
  if (parent.type === "NewExpression" && parent.callee === call) return true;
  if (parent.type === "UnaryExpression" && parent.argument === call) return true;
  if (parent.type === "UpdateExpression" && parent.argument === call) return true;
  if (parent.type === "TaggedTemplateExpression" && parent.tag === call) return true;
  return false;
}

function makeIsRuntimeIdentify(scope: ScopeIndex): (callee: Node | undefined) => boolean {
  return (callee: Node | undefined) => {
    if (callee?.type === "Identifier") return scope.resolve(callee.name, callee.start)?.runtimeIdentify === true;
    if (callee?.type !== "MemberExpression" || callee.computed || callee.object?.type !== "Identifier") return false;
    if (callee.property?.type !== "Identifier" || callee.property.name !== "identify") return false;
    const from = scope.resolve(callee.object.name, callee.object.start)?.import;
    return from !== undefined && from.imported === "*" && isRuntimeSource(from.source, RUNTIME_MODULE) && !from.omit?.includes("identify");
  };
}

function isIdentifierReference(node: Node, parent: Node | undefined): boolean {
  if (node.type !== "Identifier" || !parent) return false;
  switch (parent.type) {
    case "ImportSpecifier":
    case "ImportDefaultSpecifier":
    case "ImportNamespaceSpecifier":
    case "ExportSpecifier":
      return parent.type === "ExportSpecifier" && parent.local === node;
    case "MemberExpression":
    case "OptionalMemberExpression":
      return parent.object === node || Boolean(parent.computed && parent.property === node);
    case "ObjectProperty":
      if (parent.key === node && !parent.computed) return Boolean(parent.shorthand);
      return parent.value === node;
    case "ObjectMethod":
    case "ClassMethod":
    case "ClassProperty":
    case "ClassPrivateMethod":
    case "ClassPrivateProperty":
    case "TSPropertySignature":
    case "TSMethodSignature":
      return Boolean(parent.computed && parent.key === node);
    case "VariableDeclarator":
      return parent.id !== node;
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ClassDeclaration":
    case "ClassExpression":
    case "TSEnumDeclaration":
    case "TSInterfaceDeclaration":
    case "TSTypeAliasDeclaration":
    case "TSModuleDeclaration":
      return parent.id !== node;
    case "LabeledStatement":
    case "BreakStatement":
    case "ContinueStatement":
      return false;
    case "TSTypeReference":
    case "TSQualifiedName":
      return false;
    default:
      return true;
  }
}

function requiredModuleOf(raw: Node | null | undefined, scope: ScopeIndex): string | null {
  const init = raw ? unwrapTs(raw) : raw;
  if (
    init?.type === "CallExpression" &&
    init.callee?.type === "Identifier" &&
    init.callee.name === "require" &&
    init.arguments.length === 1 &&
    scope.resolve("require", init.callee.start) === null
  ) {
    return staticString(init.arguments[0]);
  }
  return null;
}

function ejectJsSource(file: string, source: string, removeComments: boolean): FileEjectOutcome {
  const { program, comments } = parseJsAst(file, source);
  const bindings = collectBindings(program, RUNTIME_MODULE);
  const scope = new ScopeIndex(bindings);
  const isRuntimeIdentify = makeIsRuntimeIdentify(scope);

  const edits: TextEdit[] = [];
  const followUps: ManualFollowUp[] = [];
  const unwrappedCalleeIds = new Set<number>();
  let unwrapped = 0;

  // 1. Find all runtime identify(...) calls and unwrap them.
  const ancestors: Node[] = [];
  const walkCalls = (node: Node) => {
    if (node.type === "CallExpression" && isRuntimeIdentify(node.callee)) {
      const args = node.arguments as Node[];
      const inner = args[0];
      if (inner && inner.type !== "SpreadElement") {
        const parent = ancestors[ancestors.length - 1];
        const parens = needsParensWhenUnwrapped(inner, parent, node);
        edits.push({ start: node.start, end: inner.start, text: parens ? "(" : "" });
        edits.push({ start: inner.end, end: node.end, text: parens ? ")" : "" });
        if (node.callee.type === "Identifier") {
          unwrappedCalleeIds.add(node.callee.start);
        } else if (node.callee.type === "MemberExpression" && node.callee.object?.type === "Identifier") {
          unwrappedCalleeIds.add(node.callee.object.start);
        }
        unwrapped++;
      }
    }
    ancestors.push(node);
    forEachChild(node, walkCalls);
    ancestors.pop();
  };
  walkCalls(program);

  // 2. Count remaining references to every binding (excluding declaration sites and unwrapped identify callees).
  const remainingRefs = new Map<number, number>();
  const walkRefs = (node: Node, parent: Node | undefined) => {
    if (node.type === "Identifier" && !unwrappedCalleeIds.has(node.start) && isIdentifierReference(node, parent)) {
      const b = scope.resolve(node.name, node.start);
      if (b && node.start !== b.declStart) {
        remainingRefs.set(b.declStart, (remainingRefs.get(b.declStart) ?? 0) + 1);
      }
    }
    forEachChild(node, (child) => walkRefs(child, node));
  };
  walkRefs(program, undefined);

  const refsLeft = (declStart: number): number => remainingRefs.get(declStart) ?? 0;

  let importsRemoved = 0;
  let importsPruned = 0;

  // 3. Inspect ESM ImportDeclarations and CJS require() VariableDeclarations.
  const inspectStmt = (stmt: Node) => {
    if (stmt.type === "ImportDeclaration") {
      const mod = stmt.source?.value;
      if (!isAnyCallsignRuntimeModule(mod)) return;
      const isIdentifySource = isRuntimeSource(mod, RUNTIME_MODULE);
      const specifiers = (stmt.specifiers ?? []) as Node[];

      if (stmt.importKind === "type" || stmt.importKind === "typeof") {
        const names = specifiers.map((s) => s.local?.name).filter(Boolean).join(", ");
        followUps.push({
          kind: "runtime-helper",
          file,
          message: `Kept type import from "${mod}"${names ? ` (${names})` : ""} in ${file}`,
        });
        return;
      }

      if (specifiers.length === 0) {
        followUps.push({
          kind: "runtime-helper",
          file,
          message: `Kept side-effect import "${mod}" in ${file}`,
        });
        return;
      }

      const removable: Node[] = [];
      const kept: Node[] = [];
      for (const spec of specifiers) {
        if (spec.importKind === "type" || spec.importKind === "typeof") {
          kept.push(spec);
          continue;
        }
        const declStart = spec.local?.start as number | undefined;
        if (spec.type === "ImportSpecifier") {
          const imported = (spec.imported?.name ?? spec.imported?.value) as string | undefined;
          if (isIdentifySource && imported === "identify" && declStart !== undefined && refsLeft(declStart) === 0) {
            removable.push(spec);
          } else {
            kept.push(spec);
          }
        } else if (spec.type === "ImportNamespaceSpecifier") {
          if (isIdentifySource && declStart !== undefined && refsLeft(declStart) === 0) {
            removable.push(spec);
          } else {
            kept.push(spec);
          }
        } else {
          kept.push(spec);
        }
      }

      if (kept.length === 0 && removable.length > 0) {
        edits.push(wholeLineDeletion(source, stmt.start, stmt.end));
        importsRemoved++;
        return;
      }

      if (removable.length > 0 && kept.length > 0) {
        // Prune only the removable named specifiers, keeping all other specifiers intact.
        const keptNamed = kept.filter((s) => s.type === "ImportSpecifier");
        const keptDefault = kept.find((s) => s.type === "ImportDefaultSpecifier");
        const braceStart = source.indexOf("{", stmt.start);
        const braceEnd = braceStart >= 0 ? source.indexOf("}", braceStart) : -1;
        if (braceStart >= 0 && braceEnd > braceStart && braceEnd < stmt.end) {
          if (keptNamed.length > 0) {
            const inner = keptNamed.map((s) => source.slice(s.start, s.end)).join(", ");
            edits.push({ start: braceStart, end: braceEnd + 1, text: `{ ${inner} }` });
            importsPruned++;
          } else if (keptDefault) {
            // `import Default, { identify } from "..."` -> `import Default from "..."`
            edits.push({ start: keptDefault.end, end: braceEnd + 1, text: "" });
            importsPruned++;
          }
        }
      }

      if (kept.length > 0) {
        const names = kept
          .map((s) => {
            if (s.type === "ImportSpecifier") return (s.imported?.name ?? s.imported?.value ?? s.local?.name) as string;
            if (s.type === "ImportNamespaceSpecifier") return `* as ${s.local?.name}`;
            return s.local?.name as string;
          })
          .filter(Boolean);
        followUps.push({
          kind: "runtime-helper",
          file,
          message: `Kept Callsign runtime import from "${mod}" (${names.join(", ")}) in ${file}`,
        });
      }
      return;
    }

    if (stmt.type === "VariableDeclaration") {
      const decls = (stmt.declarations ?? []) as Node[];
      const removableDecls = new Set<Node>();

      for (const decl of decls) {
        const mod = requiredModuleOf(decl.init, scope);
        if (!isAnyCallsignRuntimeModule(mod)) continue;
        const isIdentifySource = isRuntimeSource(mod, RUNTIME_MODULE);

        if (decl.id?.type === "Identifier") {
          if (isIdentifySource && refsLeft(decl.id.start) === 0) {
            removableDecls.add(decl);
          } else {
            followUps.push({
              kind: "runtime-helper",
              file,
              message: `Kept Callsign runtime require("${mod}") (${decl.id.name}) in ${file}`,
            });
          }
          continue;
        }

        if (decl.id?.type === "ObjectPattern") {
          const props = (decl.id.properties ?? []) as Node[];
          const removableProps: Node[] = [];
          const keptProps: Node[] = [];
          for (const prop of props) {
            if (prop.type === "RestElement") {
              keptProps.push(prop);
              continue;
            }
            const key = prop.computed ? null : prop.key?.type === "Identifier" ? prop.key.name : staticString(prop.key);
            if (isIdentifySource && key === "identify" && prop.value?.type === "Identifier" && refsLeft(prop.value.start) === 0) {
              removableProps.push(prop);
            } else {
              keptProps.push(prop);
            }
          }

          if (keptProps.length === 0 && removableProps.length > 0) {
            removableDecls.add(decl);
          } else {
            if (removableProps.length > 0) {
              const inner = keptProps.map((p) => source.slice(p.start, p.end)).join(", ");
              edits.push({ start: decl.id.start, end: decl.id.end, text: `{ ${inner} }` });
              importsPruned++;
            }
            const names = keptProps
              .map((p) => {
                if (p.type === "RestElement") return `...${p.argument?.name ?? ""}`;
                return (p.key?.name ?? staticString(p.key) ?? p.value?.name) as string;
              })
              .filter(Boolean);
            followUps.push({
              kind: "runtime-helper",
              file,
              message: `Kept Callsign runtime require("${mod}") (${names.join(", ")}) in ${file}`,
            });
          }
        }
      }

      if (removableDecls.size === decls.length && decls.length > 0) {
        edits.push(wholeLineDeletion(source, stmt.start, stmt.end));
        importsRemoved++;
      } else if (removableDecls.size > 0) {
        // Multiple declarators in one statement: keep the non-removable ones.
        const keptDecls = decls.filter((d) => !removableDecls.has(d));
        const firstStart = decls[0]!.start;
        const lastEnd = decls[decls.length - 1]!.end;
        edits.push({ start: firstStart, end: lastEnd, text: keptDecls.map((d) => source.slice(d.start, d.end)).join(", ") });
        importsRemoved += removableDecls.size;
      }
    }
  };

  for (const stmt of (program.body ?? []) as Node[]) inspectStmt(stmt);

  // Also check nested require() calls inside functions/blocks for manual follow-ups.
  const topDecls = new Set<Node>(((program.body ?? []) as Node[]).filter((s) => s.type === "VariableDeclaration"));
  const walkNestedRequires = (node: Node) => {
    if (node.type === "VariableDeclaration" && !topDecls.has(node)) {
      inspectStmt(node);
      return;
    }
    forEachChild(node, walkNestedRequires);
  };
  for (const stmt of (program.body ?? []) as Node[]) {
    if (!topDecls.has(stmt) && stmt.type !== "ImportDeclaration") walkNestedRequires(stmt);
  }

  // 4. Comments.
  const commentPlan = planCommentEdits(file, source, comments, removeComments);
  edits.push(...commentPlan.edits);
  followUps.push(...commentPlan.followUps);

  const text = applyEdits(source, edits);
  return {
    changed: text !== source,
    text,
    unwrapped,
    importsRemoved,
    importsPruned,
    commentsRemoved: commentPlan.commentsRemoved,
    codesStripped: commentPlan.codesStripped,
    followUps,
  };
}

// ---------------------------------------------------------------- Native language ejection

/** Blank out a range [start, end) in a mask string so identifier searches ignore it. */
function blankMaskRange(mask: string, ranges: [number, number][]): string {
  if (ranges.length === 0) return mask;
  const chars = mask.split("");
  for (const [s, e] of ranges) {
    for (let i = Math.max(0, s); i < Math.min(chars.length, e); i++) {
      if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
    }
  }
  return chars.join("");
}

function hasIdentifier(mask: string, name: string): boolean {
  return new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`).test(mask);
}

interface NativeImportPlan {
  edits: TextEdit[];
  importsRemoved: number;
  importsPruned: number;
  followUps: ManualFollowUp[];
}

function ejectPythonImports(file: string, lx: Lexed): NativeImportPlan {
  const { mask, source } = lx;
  const edits: TextEdit[] = [];
  const followUps: ManualFollowUp[] = [];
  let importsRemoved = 0;
  let importsPruned = 0;

  // 1. `from callsign import ...` (single-line or parenthesized) and `from callsign.sub import ...`
  for (const m of mask.matchAll(/^[ \t]*from[ \t]+(callsign(?:\.[\w.]+)?)[ \t]+import[ \t]+(\([^)]*\)|[^\r\n;]+)/gm)) {
    const mod = m[1]!;
    const stmtStart = m.index!;
    let stmtEnd = stmtStart + m[0].length;
    const rawList = m[2]!;
    if (rawList.startsWith("(")) {
      const open = stmtStart + m[0].indexOf("(");
      const close = closeOf(mask, open);
      if (close > 0) stmtEnd = close;
    }

    if (mod !== "callsign") {
      followUps.push({ kind: "runtime-helper", file, message: `Kept Python import from "${mod}" in ${file}` });
      continue;
    }

    const maskWithoutImport = blankMaskRange(mask, [[stmtStart, stmtEnd]]);
    const listText = source.slice(stmtStart + m[0].indexOf("import") + 6, stmtEnd);
    const cleaned = listText.replace(/^\s*\(/, "").replace(/\)\s*$/, "").replace(/\\\r?\n/g, " ");
    const parts = cleaned
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);

    const removable: string[] = [];
    const kept: string[] = [];
    for (const part of parts) {
      const idMatch = /^identify(?:\s+as\s+(\w+))?$/.exec(part);
      if (idMatch) {
        const local = idMatch[1] ?? "identify";
        if (!hasIdentifier(maskWithoutImport, local)) {
          removable.push(part);
          continue;
        }
      }
      kept.push(part);
    }

    if (kept.length === 0 && removable.length > 0) {
      edits.push(wholeLineDeletion(source, stmtStart, stmtEnd));
      importsRemoved++;
    } else if (removable.length > 0 && kept.length > 0) {
      const indent = /^[ \t]*/.exec(m[0])?.[0] ?? "";
      edits.push({ start: stmtStart, end: stmtEnd, text: `${indent}from callsign import ${kept.join(", ")}` });
      importsPruned++;
      followUps.push({
        kind: "runtime-helper",
        file,
        message: `Kept Callsign runtime import from "callsign" (${kept.join(", ")}) in ${file}`,
      });
    } else if (kept.length > 0) {
      followUps.push({
        kind: "runtime-helper",
        file,
        message: `Kept Callsign runtime import from "callsign" (${kept.join(", ")}) in ${file}`,
      });
    }
  }

  // 2. `import callsign [as cs]` (possibly comma-separated like `import os, callsign`)
  for (const m of mask.matchAll(/^[ \t]*import[ \t]+([^\r\n;]+)/gm)) {
    const stmtStart = m.index!;
    const stmtEnd = stmtStart + m[0].length;
    const parts = m[1]!
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    const callsignParts = parts.filter((p) => /^callsign(?:\.[\w.]+)?(?:\s+as\s+\w+)?$/.test(p));
    if (callsignParts.length === 0) continue;

    const maskWithoutImport = blankMaskRange(mask, [[stmtStart, stmtEnd]]);
    const kept: string[] = [];
    const keptCallsign: string[] = [];
    let removedAny = false;
    for (const part of parts) {
      const cs = /^callsign(?:\s+as\s+(\w+))?$/.exec(part);
      if (cs) {
        const local = cs[1] ?? "callsign";
        if (!hasIdentifier(maskWithoutImport, local)) {
          removedAny = true;
          continue;
        }
        keptCallsign.push(part);
      } else if (/^callsign\.[\w.]+/.test(part)) {
        keptCallsign.push(part);
      }
      kept.push(part);
    }

    if (kept.length === 0 && removedAny) {
      edits.push(wholeLineDeletion(source, stmtStart, stmtEnd));
      importsRemoved++;
    } else if (removedAny && kept.length > 0) {
      const indent = /^[ \t]*/.exec(m[0])?.[0] ?? "";
      edits.push({ start: stmtStart, end: stmtEnd, text: `${indent}import ${kept.join(", ")}` });
      importsPruned++;
    }
    if (keptCallsign.length > 0) {
      followUps.push({
        kind: "runtime-helper",
        file,
        message: `Kept Callsign runtime import (${keptCallsign.join(", ")}) in ${file}`,
      });
    }
  }

  return { edits, importsRemoved, importsPruned, followUps };
}

function ejectGoImports(file: string, lx: Lexed): NativeImportPlan {
  const { mask, source } = lx;
  const edits: TextEdit[] = [];
  const followUps: ManualFollowUp[] = [];
  let importsRemoved = 0;

  for (const m of mask.matchAll(/^import\s*(\(|(?=[\w."]))/gm)) {
    const stmtStart = m.index!;
    if (m[1] === "(") {
      const open = stmtStart + m[0].length - 1;
      const close = closeOf(mask, open);
      if (close < 0) continue;

      const specs: { start: number; end: number; path: string; local: string }[] = [];
      let from = open + 1;
      for (let k = open + 1; k <= close - 1; k++) {
        if (k === close - 1 || mask[k] === "\n" || mask[k] === ";") {
          const slice = mask.slice(from, k);
          const sm = /^\s*([\w.]+\s+)?"/.exec(slice);
          if (sm) {
            const strAt = from + sm[0].length - 1;
            const str = lx.stringAt(strAt);
            if (str) {
              const path = source.slice(str.contentStart, str.contentEnd);
              const alias = sm[1]?.trim();
              specs.push({ start: from, end: k, path, local: alias ?? (path === GO_MODULE ? "callsign" : path.split("/").pop()!) });
            }
          }
          from = k + 1;
        }
      }

      const csSpecs = specs.filter((s) => s.path === GO_MODULE);
      if (csSpecs.length === 0) continue;

      const maskWithoutBlock = blankMaskRange(mask, [[stmtStart, close]]);
      const removable = csSpecs.filter((s) => s.local !== "_" && s.local !== "." && !hasIdentifier(maskWithoutBlock, s.local));
      const keptCs = csSpecs.filter((s) => !removable.includes(s));

      if (removable.length === specs.length) {
        // Entire import (...) block only contained Callsign -> remove the whole block.
        let del = wholeLineDeletion(source, stmtStart, close);
        // Also collapse an extra blank line left before it if preceded by blank line.
        if (del.start >= 2 && source.slice(del.start - 2, del.start) === "\n\n") {
          del = { ...del, start: del.start - 1 };
        } else if (del.start >= 4 && source.slice(del.start - 4, del.start) === "\r\n\r\n") {
          del = { ...del, start: del.start - 2 };
        }
        edits.push(del);
        importsRemoved += removable.length;
      } else {
        for (const s of removable) {
          let del = wholeLineDeletion(source, s.start, s.end);
          // If removing this spec leaves a blank line immediately before `)`, remove that blank line too.
          const after = source.slice(del.end);
          if (/^[ \t]*\)/.test(after)) {
            if (del.start >= 2 && source.slice(del.start - 2, del.start) === "\n\n") {
              del = { ...del, start: del.start - 1 };
            } else if (del.start >= 4 && source.slice(del.start - 4, del.start) === "\r\n\r\n") {
              del = { ...del, start: del.start - 2 };
            }
          }
          edits.push(del);
          importsRemoved++;
        }
      }

      for (const s of keptCs) {
        followUps.push({
          kind: "runtime-helper",
          file,
          message: `Kept Go Callsign import "${GO_MODULE}" (${s.local}) in ${file}`,
        });
      }
    } else {
      const s = stmtStart + 6;
      const nl = mask.indexOf("\n", s);
      const lineEnd = nl < 0 ? mask.length : mask[nl - 1] === "\r" ? nl - 1 : nl;
      const sm = /^\s*([\w.]+\s+)?"/.exec(mask.slice(s, lineEnd));
      if (!sm) continue;
      const str = lx.stringAt(s + sm[0].length - 1);
      if (!str) continue;
      const path = source.slice(str.contentStart, str.contentEnd);
      if (path !== GO_MODULE) continue;
      const local = sm[1]?.trim() ?? "callsign";
      const maskWithoutImport = blankMaskRange(mask, [[stmtStart, lineEnd]]);
      if (local !== "_" && local !== "." && !hasIdentifier(maskWithoutImport, local)) {
        let del = wholeLineDeletion(source, stmtStart, lineEnd);
        if (del.start >= 2 && source.slice(del.start - 2, del.start) === "\n\n") {
          del = { ...del, start: del.start - 1 };
        } else if (del.start >= 4 && source.slice(del.start - 4, del.start) === "\r\n\r\n") {
          del = { ...del, start: del.start - 2 };
        }
        edits.push(del);
        importsRemoved++;
      } else {
        followUps.push({
          kind: "runtime-helper",
          file,
          message: `Kept Go Callsign import "${GO_MODULE}" (${local}) in ${file}`,
        });
      }
    }
  }

  return { edits, importsRemoved, importsPruned: 0, followUps };
}

function ejectJvmImports(file: string, lx: Lexed): NativeImportPlan {
  const { mask, source } = lx;
  const edits: TextEdit[] = [];
  const followUps: ManualFollowUp[] = [];
  let importsRemoved = 0;

  const pkgRe = escapeRegExp(JVM_PACKAGE);
  const re = new RegExp(`^[ \\t]*import\\s+(?:static\\s+)?${pkgRe}\\.([^\\r\\n;]+)\\s*;?`, "gm");
  for (const m of mask.matchAll(re)) {
    const stmtStart = m.index!;
    const stmtEnd = stmtStart + m[0].length;
    const target = m[1]!.trim();
    const maskWithoutImport = blankMaskRange(mask, [[stmtStart, stmtEnd]]);

    const aliasMatch = /\bas\s+(\w+)$/.exec(target);
    const localName = aliasMatch
      ? aliasMatch[1]!
      : target === "Callsign" || target === "*"
        ? "Callsign"
        : target === "Callsign.identify"
          ? "identify"
          : null;

    if (localName !== null && !hasIdentifier(maskWithoutImport, localName)) {
      edits.push(wholeLineDeletion(source, stmtStart, stmtEnd));
      importsRemoved++;
    } else {
      followUps.push({
        kind: "runtime-helper",
        file,
        message: `Kept Callsign JVM import "${JVM_PACKAGE}.${target}" in ${file}`,
      });
    }
  }

  // Check for remaining fully-qualified JVM runtime references (e.g. io.github.evangribar.callsign.Callsign.getErrorCode).
  const remainingMask = blankMaskRange(
    mask,
    edits.map((e) => [e.start, e.end]),
  );
  if (remainingMask.includes(`${JVM_PACKAGE}.`) && followUps.length === 0) {
    followUps.push({
      kind: "runtime-helper",
      file,
      message: `Remaining Callsign runtime reference (${JVM_PACKAGE}.*) in ${file}`,
    });
  }

  return { edits, importsRemoved, importsPruned: 0, followUps };
}

function ejectDotnetImports(file: string, lx: Lexed): NativeImportPlan {
  const { mask, source } = lx;
  const edits: TextEdit[] = [];
  const followUps: ManualFollowUp[] = [];
  let importsRemoved = 0;

  const nsRe = escapeRegExp(DOTNET_NAMESPACE);
  const re = new RegExp(`^[ \\t]*(?:global\\s+)?using\\s+(?:static\\s+)?${nsRe}(?:\\.[^\\r\\n;]+)?\\s*;`, "gm");
  for (const m of mask.matchAll(re)) {
    const stmtStart = m.index!;
    const stmtEnd = stmtStart + m[0].length;
    const maskWithoutImport = blankMaskRange(mask, [[stmtStart, stmtEnd]]);
    if (!hasIdentifier(maskWithoutImport, "Callsign") && !hasIdentifier(maskWithoutImport, DOTNET_NAMESPACE)) {
      edits.push(wholeLineDeletion(source, stmtStart, stmtEnd));
      importsRemoved++;
    } else {
      followUps.push({
        kind: "runtime-helper",
        file,
        message: `Kept C# Callsign using directive "${m[0].trim()}" in ${file}`,
      });
    }
  }

  const remainingMask = blankMaskRange(
    mask,
    edits.map((e) => [e.start, e.end]),
  );
  if (hasIdentifier(remainingMask, DOTNET_NAMESPACE) && followUps.length === 0) {
    followUps.push({
      kind: "runtime-helper",
      file,
      message: `Remaining Callsign runtime reference (${DOTNET_NAMESPACE}) in ${file}`,
    });
  }

  return { edits, importsRemoved, importsPruned: 0, followUps };
}

function ejectPhpImports(file: string, lx: Lexed): NativeImportPlan {
  const { mask, source } = lx;
  const edits: TextEdit[] = [];
  const followUps: ManualFollowUp[] = [];
  let importsRemoved = 0;

  const re = /^[ \t]*use\s+function\s+\\?Callsign\\identify(?:\s+as\s+(\w+))?\s*;/gm;
  for (const m of mask.matchAll(re)) {
    const stmtStart = m.index!;
    const stmtEnd = stmtStart + m[0].length;
    const local = m[1] ?? "identify";
    const maskWithoutImport = blankMaskRange(mask, [[stmtStart, stmtEnd]]);
    if (!hasIdentifier(maskWithoutImport, local)) {
      edits.push(wholeLineDeletion(source, stmtStart, stmtEnd));
      importsRemoved++;
    } else {
      followUps.push({
        kind: "runtime-helper",
        file,
        message: `Kept PHP Callsign import "${m[0].trim()}" in ${file}`,
      });
    }
  }

  const remainingMask = blankMaskRange(
    mask,
    edits.map((e) => [e.start, e.end]),
  );
  if (/\\?Callsign\\/.test(remainingMask) && followUps.length === 0) {
    followUps.push({
      kind: "runtime-helper",
      file,
      message: `Remaining Callsign PHP runtime reference (\\Callsign\\*) in ${file}`,
    });
  }

  return { edits, importsRemoved, importsPruned: 0, followUps };
}

function ejectRubyImports(file: string, lx: Lexed): NativeImportPlan {
  const { mask, source } = lx;
  const edits: TextEdit[] = [];
  const followUps: ManualFollowUp[] = [];
  let importsRemoved = 0;

  // Match `require "callsign"`, `require 'callsign'`, `require("callsign")`, etc.
  for (const m of source.matchAll(/^[ \t]*require[ \t(]*["']callsign["'][ \t)]*(?=\r?$)/gm)) {
    const stmtStart = m.index!;
    const stmtEnd = stmtStart + m[0].length;
    // Ignore if inside a comment (mask is blank there).
    if (mask.slice(stmtStart, stmtEnd).trim() === "") continue;
    const maskWithoutImport = blankMaskRange(mask, [[stmtStart, stmtEnd]]);
    if (!hasIdentifier(maskWithoutImport, "Callsign")) {
      edits.push(wholeLineDeletion(source, stmtStart, stmtEnd));
      importsRemoved++;
    } else {
      followUps.push({
        kind: "runtime-helper",
        file,
        message: `Kept Ruby require "callsign" in ${file}`,
      });
    }
  }

  return { edits, importsRemoved, importsPruned: 0, followUps };
}

function ejectNativeImports(file: string, lang: LanguageSpec, lx: Lexed): NativeImportPlan {
  switch (lang.native) {
    case "python":
      return ejectPythonImports(file, lx);
    case "go":
      return ejectGoImports(file, lx);
    case "java":
    case "kotlin":
      return ejectJvmImports(file, lx);
    case "csharp":
      return ejectDotnetImports(file, lx);
    case "php":
      return ejectPhpImports(file, lx);
    case "ruby":
      return ejectRubyImports(file, lx);
    default:
      return { edits: [], importsRemoved: 0, importsPruned: 0, followUps: [] };
  }
}

function lazyIdentifiers(lx: Lexed): () => ReadonlySet<string> {
  let used: Set<string> | null = null;
  return () => {
    if (used === null) used = identifiersIn(lx.mask);
    return used;
  };
}

function ejectForeignSource(file: string, source: string, lang: LanguageSpec, removeComments: boolean): FileEjectOutcome {
  const lx = lex(source, lang);
  const detector = lang.native ? DETECTORS[lang.native] : undefined;
  const identifyCalls: IdentifyCall[] = detector
    ? detector.detect({ file, lx, isErrorClass: () => false, identifiers: lazyIdentifiers(lx) }).identifyCalls
    : [];

  // 1. Unwrap identifyCalls using prefix/suffix deletions so nested calls stay valid.
  const unwrapEdits: TextEdit[] = [];
  for (const call of identifyCalls) {
    unwrapEdits.push({ start: call.start, end: call.innerStart, text: "" });
    unwrapEdits.push({ start: call.innerEnd, end: call.end, text: "" });
  }
  const unwrappedText = applyEdits(source, unwrapEdits);

  // 2. Re-lex unwrapped text so import removal and comment handling see accurate post-unwrap offsets and references.
  const lxAfterUnwrap = unwrapEdits.length > 0 ? lex(unwrappedText, lang) : lx;
  const importPlan = ejectNativeImports(file, lang, lxAfterUnwrap);
  const commentPlan = planCommentEdits(file, unwrappedText, lxAfterUnwrap.comments, removeComments);

  const finalText = applyEdits(unwrappedText, [...importPlan.edits, ...commentPlan.edits]);

  return {
    changed: finalText !== source,
    text: finalText,
    unwrapped: identifyCalls.length,
    importsRemoved: importPlan.importsRemoved,
    importsPruned: importPlan.importsPruned,
    commentsRemoved: commentPlan.commentsRemoved,
    codesStripped: commentPlan.codesStripped,
    followUps: [...importPlan.followUps, ...commentPlan.followUps],
  };
}

// ---------------------------------------------------------------- Round-trip verification

function verifyEjectedSource(file: string, text: string, lang: LanguageSpec | undefined, removeComments: boolean): void {
  if (!lang) {
    // JS/TS: must parse cleanly with Babel and have zero remaining runtime identify(...) calls.
    const { program, comments } = parseJsAst(file, text);
    const scope = new ScopeIndex(collectBindings(program, RUNTIME_MODULE));
    const isRuntimeIdentify = makeIsRuntimeIdentify(scope);
    let remainingIdentify = 0;
    const walk = (node: Node) => {
      if (node.type === "CallExpression" && isRuntimeIdentify(node.callee)) remainingIdentify++;
      forEachChild(node, walk);
    };
    walk(program);
    if (remainingIdentify > 0) {
      throw new Error(`ejected output still contains ${remainingIdentify} identify() call(s)`);
    }
    const marks = collectMarks(comments, text);
    if (removeComments && marks.length > 0) {
      throw new Error(`ejected output still contains ${marks.length} callsign:failure comment(s)`);
    }
    if (!removeComments && marks.some((m) => m.code !== null)) {
      throw new Error("ejected output still contains assigned codes in callsign:failure comments");
    }
    // Also verify scanSource succeeds cleanly.
    const after = scanSource(file, text);
    if (after.sites.some((s) => s.type !== "failure-site" && s.code !== null)) {
      throw new Error("ejected output still reports identified error sites");
    }
    return;
  }

  // Native / catalog language: re-lex and re-detect.
  const lx = lex(text, lang);
  const detector = lang.native ? DETECTORS[lang.native] : undefined;
  if (detector) {
    const det = detector.detect({ file, lx, isErrorClass: () => false, identifiers: lazyIdentifiers(lx) });
    if (det.identifyCalls.length > 0) {
      throw new Error(`ejected output still contains ${det.identifyCalls.length} identify() call(s)`);
    }
  }
  const marks = collectMarks(lx.comments as unknown as Node[], text);
  if (removeComments && marks.length > 0) {
    throw new Error(`ejected output still contains ${marks.length} callsign:failure comment(s)`);
  }
  if (!removeComments && marks.some((m) => m.code !== null)) {
    throw new Error("ejected output still contains assigned codes in callsign:failure comments");
  }
}

// ---------------------------------------------------------------- Artifact cleanup

/**
 * True only when `.github/workflows/callsign.yml` contains solely Callsign's workflow job
 * (no custom non-Callsign jobs or unrelated steps). Conservative: returns false if unsure.
 */
function isCallsignOnlyWorkflow(content: string): boolean {
  const lines = content.split(/\r?\n/);
  const jobsIdx = lines.findIndex((l) => /^jobs\s*:\s*(#.*)?$/.test(l));
  if (jobsIdx < 0) return false;

  const jobNames: string[] = [];
  const jobBodyLines: string[] = [];
  for (let i = jobsIdx + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\S/.test(line) && !/^\s*#/.test(line)) break; // next top-level key
    const jm = /^  ([A-Za-z0-9_-]+)\s*:\s*(#.*)?$/.exec(line);
    if (jm) {
      jobNames.push(jm[1]!);
    } else {
      jobBodyLines.push(line);
    }
  }

  if (jobNames.length !== 1) return false;
  const body = jobBodyLines.join("\n");
  const mentionsCallsign = /EvanGribar\/Callsign@/i.test(body) || /\bcallsign\s+check\b/.test(body);
  if (!mentionsCallsign) return false;

  // Check every `uses:` step in the job is standard checkout/setup/Callsign.
  for (const m of body.matchAll(/^\s*-?\s*uses\s*:\s*([^\s#]+)/gm)) {
    const action = m[1]!;
    const allowed =
      /^actions\/checkout@/.test(action) ||
      /^actions\/setup-node@/.test(action) ||
      /^pnpm\/action-setup@/.test(action) ||
      /^EvanGribar\/Callsign@/.test(action);
    if (!allowed) return false;
  }

  // Check every `run:` step is install or callsign check only.
  for (const m of body.matchAll(/^\s*-?\s*run\s*:\s*(.+)$/gm)) {
    const cmd = m[1]!.trim();
    const allowed =
      /\bcallsign\s+check\b/.test(cmd) ||
      /^(?:npm|pnpm|yarn|bun)\s+(?:ci|install)\b/.test(cmd);
    if (!allowed) return false;
  }

  return true;
}

/**
 * Remove the `## Error codes (Callsign)` section (up to the next `#` or `##` heading, or EOF).
 * Returns `{ changed: false }` if the heading is absent, or `{ changed: true, empty, text }`.
 */
function stripAgentsCallsignSection(content: string): { changed: false } | { changed: true; empty: boolean; text: string } {
  const m = AGENTS_HEADING.exec(content);
  if (!m) return { changed: false };
  const start = m.index;
  const afterHeading = start + m[0].length;
  const rest = content.slice(afterHeading);
  const nextHeading = /\r?\n#{1,2}[ \t]+\S/.exec(rest);
  const end = nextHeading ? afterHeading + nextHeading.index + 1 : content.length;

  const before = content.slice(0, start).replace(/[ \t\r\n]+$/, "");
  const after = content.slice(end).replace(/^[ \t\r\n]+/, "");

  if (before === "" && after === "") {
    return { changed: true, empty: true, text: "" };
  }
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const combined = before && after ? `${before}${eol}${eol}${after}` : before || after;
  return { changed: true, empty: false, text: combined.endsWith("\n") ? combined : `${combined}${eol}` };
}

function removeSafeFile(root: string, relPath: string, dryRun: boolean): boolean {
  const abs = resolve(root, relPath);
  if (!existsSync(abs) || isSymlink(abs) || !isInsideRoot(root, abs)) return false;
  if (!dryRun) safeUnlinkSync(abs);
  return true;
}

function removeSafeDir(root: string, relPath: string, dryRun: boolean): boolean {
  const abs = resolve(root, relPath);
  if (!existsSync(abs) || isSymlink(abs) || !isInsideRoot(root, abs)) return false;
  if (!dryRun) rmSync(abs, { recursive: true, force: true });
  return true;
}

function cleanArtifacts(
  root: string,
  loaded: LoadedConfig | null,
  dryRun: boolean,
  options: { includeWorkflow: boolean; includeAgents: boolean },
): { artifacts: EjectArtifact[]; followUps: ManualFollowUp[] } {
  const artifacts: EjectArtifact[] = [];
  const followUps: ManualFollowUp[] = [];

  // 1. callsign.config.json
  if (removeSafeFile(root, CONFIG_FILE, dryRun)) {
    artifacts.push({ path: CONFIG_FILE, kind: "config", action: "removed" });
  }

  // 2. Custom registry / baseline outside `.callsign/`
  if (loaded) {
    const regRel = toPosix(loaded.config.registry).replace(/^\.\//, "");
    if (!regRel.startsWith(".callsign/") && regRel !== ".callsign") {
      if (removeSafeFile(root, regRel, dryRun)) {
        artifacts.push({ path: regRel, kind: "registry", action: "removed" });
      }
    }
    const baseRel = toPosix(loaded.config.baseline).replace(/^\.\//, "");
    if (!baseRel.startsWith(".callsign/") && baseRel !== ".callsign") {
      if (removeSafeFile(root, baseRel, dryRun)) {
        artifacts.push({ path: baseRel, kind: "baseline", action: "removed" });
      }
    }
  }

  // 3. `.callsign/` directory (registry, baseline, standalone CLI)
  if (removeSafeDir(root, ".callsign", dryRun)) {
    artifacts.push({ path: ".callsign", kind: "directory", action: "removed" });
  }

  // 4. `.github/workflows/callsign.yml`
  if (options.includeWorkflow) {
    const wfRel = ".github/workflows/callsign.yml";
    const wfAbs = resolve(root, wfRel);
    if (existsSync(wfAbs) && !isSymlink(wfAbs) && isInsideRoot(root, wfAbs)) {
      const content = readTextFile(wfAbs, (p) => readFileSync(p, "utf8"));
      if (content !== null && isCallsignOnlyWorkflow(content)) {
        if (!dryRun) safeUnlinkSync(wfAbs);
        artifacts.push({ path: wfRel, kind: "workflow", action: "removed" });
      } else {
        followUps.push({
          kind: "workflow",
          file: wfRel,
          message: `Kept ${wfRel} because it contains custom jobs or steps; remove Callsign steps by hand`,
        });
      }
    }
  }

  // 5. `AGENTS.md` and `CLAUDE.md`
  if (options.includeAgents) {
    for (const docName of ["AGENTS.md", "CLAUDE.md"]) {
      const abs = resolve(root, docName);
      if (!existsSync(abs) || isSymlink(abs) || !isInsideRoot(root, abs)) continue;
      const content = readTextFile(abs, (p) => readFileSync(p, "utf8"));
      if (content === null) continue;
      const stripped = stripAgentsCallsignSection(content);
      if (!stripped.changed) continue;
      if (stripped.empty) {
        if (!dryRun) safeUnlinkSync(abs);
        artifacts.push({ path: docName, kind: "agents", action: "removed" });
      } else {
        if (!dryRun) atomicWrite(abs, stripped.text);
        artifacts.push({ path: docName, kind: "agents", action: "updated" });
      }
    }
  }

  return { artifacts, followUps };
}

// ---------------------------------------------------------------- Package uninstall suggestions

function hasPkgDep(pkg: PackageJson | null, name: string): boolean {
  if (!pkg) return false;
  return Boolean(pkg.dependencies?.[name] !== undefined || pkg.devDependencies?.[name] !== undefined || pkg.optionalDependencies?.[name] !== undefined);
}

function jsUninstallCommand(pm: string | null, packages: string[], isWorkspaceRoot = false): string {
  const list = packages.join(" ");
  switch (pm) {
    case "pnpm":
      return isWorkspaceRoot ? `pnpm -w remove ${list}` : `pnpm remove ${list}`;
    case "yarn":
      return `yarn remove ${list}`;
    case "bun":
      return `bun remove ${list}`;
    default:
      return `npm uninstall ${list}`;
  }
}

function detectUninstallCommands(
  root: string,
  touchedLanguages: Set<string>,
  options: { isWorkspaceRoot?: boolean } = {},
): { commands: string[]; followUps: ManualFollowUp[] } {
  const commands: string[] = [];
  const followUps: ManualFollowUp[] = [];

  // JS/TS packages
  const pkg = readPackageJson(root);
  const jsPkgs: string[] = [];
  if (hasPkgDep(pkg, RUNTIME_MODULE)) jsPkgs.push(RUNTIME_MODULE);
  if (hasPkgDep(pkg, CLI_PACKAGE)) jsPkgs.push(CLI_PACKAGE);
  if (jsPkgs.length > 0) {
    const { packageManager } = detectCliRunner(root);
    const cmd = jsUninstallCommand(packageManager, jsPkgs, options.isWorkspaceRoot);
    commands.push(cmd);
  }

  // Python
  const hasPythonRuntime =
    touchedLanguages.has("python") ||
    ["pyproject.toml", "requirements.txt", "setup.py", "setup.cfg", "Pipfile"].some((f) => {
      const txt = readTextFile(join(root, f), (p) => readFileSync(p, "utf8"));
      return txt !== null && /\bcallsign[-_]runtime\b/i.test(txt);
    });
  if (hasPythonRuntime) {
    commands.push("pip uninstall callsign-runtime");
  }

  // Go
  const goMod = readTextFile(join(root, "go.mod"), (p) => readFileSync(p, "utf8"));
  if (touchedLanguages.has("go") || (goMod !== null && goMod.includes(GO_MODULE))) {
    commands.push("go mod tidy");
  }

  // PHP
  const composer = readTextFile(join(root, "composer.json"), (p) => readFileSync(p, "utf8"));
  if (touchedLanguages.has("php") || (composer !== null && /callsign/i.test(composer))) {
    commands.push("composer remove evangribar/callsign-runtime");
  }

  // Ruby
  const gemfile = readTextFile(join(root, "Gemfile"), (p) => readFileSync(p, "utf8"));
  if (touchedLanguages.has("ruby") || (gemfile !== null && /callsign/i.test(gemfile))) {
    commands.push("gem uninstall callsign-runtime");
  }

  // Java / Kotlin
  const jvmBuild = ["pom.xml", "build.gradle", "build.gradle.kts"].find((f) => {
    const txt = readTextFile(join(root, f), (p) => readFileSync(p, "utf8"));
    return txt !== null && txt.includes(JVM_PACKAGE);
  });
  if (touchedLanguages.has("java") || touchedLanguages.has("kotlin") || jvmBuild) {
    followUps.push({
      kind: "package",
      file: jvmBuild ?? null,
      message: `Remove the ${JVM_PACKAGE} dependency from your JVM build file (${jvmBuild ?? "pom.xml / build.gradle"})`,
    });
  }

  // C# (.NET)
  let csproj: string | null = null;
  if (isDirectory(root)) {
    try {
      for (const f of readdirSync(root)) {
        if (!f.endsWith(".csproj")) continue;
        const txt = readTextFile(join(root, f), (p) => readFileSync(p, "utf8"));
        if (txt && /Callsign/i.test(txt)) {
          csproj = f;
          break;
        }
      }
    } catch {}
  }
  if (touchedLanguages.has("csharp") || csproj) {
    followUps.push({
      kind: "package",
      file: csproj,
      message: `Remove the Callsign.Runtime reference from ${csproj ?? "your .csproj file"}`,
    });
  }

  return { commands, followUps };
}

// ---------------------------------------------------------------- Single-project eject

export async function eject(loaded: LoadedConfig, options: EjectOptions = {}): Promise<EjectResult> {
  return ejectProject(loaded, options, { includeWorkflow: true, includeAgents: true });
}

async function ejectProject(
  loaded: LoadedConfig,
  options: EjectOptions,
  artifactOpts: { includeWorkflow: boolean; includeAgents: boolean },
): Promise<EjectResult> {
  const dryRun = options.dryRun ?? false;
  const keepArtifacts = options.keepArtifacts ?? false;
  const removeComments = options.removeComments ?? false;

  const scan = await scanProject(loaded, { includeSource: true });
  const result: EjectResult = {
    ok: true,
    dryRun,
    filesChanged: [],
    edits: [],
    unwrapped: 0,
    importsRemoved: 0,
    importsPruned: 0,
    commentsRemoved: 0,
    codesStripped: 0,
    artifacts: [],
    manualFollowUps: [],
    uninstallCommands: [],
    skipped: [],
    problems: scan.problems,
  };

  // Guardrail: refuse to modify any source file (or delete artifacts) when scan reports parse problems.
  if (scan.problems.length > 0) {
    result.ok = false;
    return result;
  }

  const touchedLanguages = new Set<string>();

  for (const fs of scan.files) {
    const lang = (fs.language ? languageById(fs.language) : languageOf(fs.file)) ?? undefined;
    const outcome = lang
      ? ejectForeignSource(fs.file, fs.source, lang, removeComments)
      : ejectJsSource(fs.file, fs.source, removeComments);

    result.manualFollowUps.push(...outcome.followUps);
    if (!outcome.changed) continue;

    const target = join(loaded.root, fs.file);
    if (isSymlink(target) || !isInsideRoot(loaded.root, target)) {
      result.skipped.push({ file: fs.file, reason: "File is a symlink or resolves outside the project root" });
      result.ok = false;
      continue;
    }

    try {
      verifyEjectedSource(fs.file, outcome.text, lang, removeComments);
    } catch (err) {
      result.skipped.push({ file: fs.file, reason: `Unsafe transformation: ${(err as Error).message}` });
      result.ok = false;
      continue;
    }

    if (!dryRun) atomicWrite(target, outcome.text);
    const langId = lang?.id ?? "javascript";
    if (outcome.unwrapped > 0 || outcome.importsRemoved > 0 || outcome.importsPruned > 0) {
      touchedLanguages.add(langId);
    }
    result.filesChanged.push(fs.file);
    result.edits.push({
      file: fs.file,
      language: langId,
      unwrapped: outcome.unwrapped,
      importsRemoved: outcome.importsRemoved,
      importsPruned: outcome.importsPruned,
      commentsRemoved: outcome.commentsRemoved,
      codesStripped: outcome.codesStripped,
    });
    result.unwrapped += outcome.unwrapped;
    result.importsRemoved += outcome.importsRemoved;
    result.importsPruned += outcome.importsPruned;
    result.commentsRemoved += outcome.commentsRemoved;
    result.codesStripped += outcome.codesStripped;
  }

  if (!keepArtifacts && result.ok) {
    const cleaned = cleanArtifacts(loaded.root, loaded, dryRun, artifactOpts);
    result.artifacts.push(...cleaned.artifacts);
    result.manualFollowUps.push(...cleaned.followUps);
  }

  const uninstall = detectUninstallCommands(loaded.root, touchedLanguages);
  result.uninstallCommands.push(...uninstall.commands);
  result.manualFollowUps.push(...uninstall.followUps);

  return result;
}

// ---------------------------------------------------------------- Workspace eject

export async function ejectWorkspace(
  workspaceRoot: string,
  projects: LoadedProject[],
  options: EjectOptions = {},
): Promise<WorkspaceEjectResult> {
  const dryRun = options.dryRun ?? false;
  const keepArtifacts = options.keepArtifacts ?? false;

  const rootIncluded = projects.some((p) => p.dir === ".");

  const workspaces = await runInWorkspace(projects, async (p) => {
    const r = await ejectProject(p.loaded, options, {
      includeWorkflow: p.dir === ".",
      includeAgents: true,
    });
    return { ...describeProject(p), ...r };
  });

  const allOk = workspaces.every((w) => w.ok);

  let rootArtifacts: EjectArtifact[] = [];
  const rootFollowUps: ManualFollowUp[] = [];
  if (!keepArtifacts && allOk && !rootIncluded) {
    const cleaned = cleanArtifacts(workspaceRoot, null, dryRun, {
      includeWorkflow: true,
      includeAgents: true,
    });
    rootArtifacts = cleaned.artifacts;
    rootFollowUps.push(...cleaned.followUps);
  }

  // Aggregate manual follow-ups with workspace-relative paths.
  const manualFollowUps: ManualFollowUp[] = [];
  for (const w of workspaces) {
    for (const f of w.manualFollowUps) {
      manualFollowUps.push({
        ...f,
        file: f.file ? fromRoot(w.dir, f.file) : null,
      });
    }
  }
  manualFollowUps.push(...rootFollowUps);

  // Deduplicate uninstall commands across packages + workspace root.
  const uninstallSet = new Set<string>();
  const rootPkgUninstall = detectUninstallCommands(workspaceRoot, new Set(), { isWorkspaceRoot: true });
  for (const cmd of rootPkgUninstall.commands) uninstallSet.add(cmd);
  for (const w of workspaces) {
    for (const cmd of w.uninstallCommands) {
      // Prefix package-scoped JS uninstall if not at root so user knows which package has it.
      if (w.dir !== "." && /^(?:npm uninstall|pnpm remove|yarn remove|bun remove)\s/.test(cmd)) {
        uninstallSet.add(`${cmd}  # in ${w.dir}`);
      } else {
        uninstallSet.add(cmd);
      }
    }
  }

  const allArtifacts = [...workspaces.flatMap((w) => w.artifacts), ...rootArtifacts];

  return {
    ok: allOk,
    dryRun,
    workspaces,
    rootArtifacts,
    manualFollowUps,
    uninstallCommands: [...uninstallSet],
    summary: {
      projects: workspaces.length,
      filesChanged: workspaces.reduce((n, w) => n + w.filesChanged.length, 0),
      unwrapped: workspaces.reduce((n, w) => n + w.unwrapped, 0),
      importsRemoved: workspaces.reduce((n, w) => n + w.importsRemoved, 0),
      importsPruned: workspaces.reduce((n, w) => n + w.importsPruned, 0),
      artifactsRemoved: allArtifacts.filter((a) => a.action === "removed").length,
      artifactsUpdated: allArtifacts.filter((a) => a.action === "updated").length,
    },
  };
}
