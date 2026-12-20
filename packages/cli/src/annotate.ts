/**
 * Reviewed failure annotations: `callsign annotate --plan` writes a review file listing the
 * failure candidates worth a decision, a reviewer (usually the coding agent) marks each entry
 * accept or reject, and `callsign annotate --apply` adds a `// callsign:failure <label>` comment
 * for each accepted entry. Nothing here marks a site on its own: the detector is only a source of
 * suggestions, and a site is annotated only after an explicit `accept`.
 *
 * Only comments are written, never code, so behavior cannot change. A file is rewritten only
 * when it is byte-identical to the one the plan was made from, and the result is re-parsed to
 * confirm that the new comment is a valid mark. No AI, no network.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { forEachChild, walk, type Node } from "./ast.js";
import { resolveInside } from "./boundary.js";
import type { LoadedConfig } from "./config.js";
import { ConfigError } from "./config.js";
import { collectMarks, type FailureIntent, type FailureMark } from "./failure-marks.js";
import { scanFailures, type FailureSite } from "./failures.js";
import { parseAst, type ParsedAst } from "./parse-options.js";
import { languageOf } from "./languages/catalog.js";

import { DEFAULT_PLAN } from "./constants.js";

const PLAN_KIND = "callsign-annotation-plan";
export { DEFAULT_PLAN };
const MAX_LABEL = 120;

export type Decision = "pending" | "accept" | "reject";
const VALID_INTENTS: readonly FailureIntent[] = ["user-facing", "internal", "unspecified"];

export interface PlanEntry {
  /** Stable across line moves: what a decision is remembered by. */
  key: string;
  file: string;
  line: number;
  column: number;
  symbol: string | null;
  pattern: FailureSite["pattern"];
  handling: FailureSite["handling"];
  confidence: FailureSite["confidence"];
  dependency: FailureSite["dependency"];
  guarded: string | null;
  reasons: string[];
  /** SHA-256 of the file the entry was planned from; `apply` refuses a file that changed. */
  fileHash: string;
  /** SHA-256 of the site's own code (the whole `try` statement, or the statement). A decision is carried over a re-plan only while this is unchanged. */
  siteHash: string;
  /** The code around the site, for the reviewer. */
  snippet: string;
  /** Edit this, or leave it. It becomes the text after `// callsign:failure`. */
  label: string;
  /** Who is meant to see the failure's code (`"user-facing"`, `"internal"`, or `"unspecified"`). */
  intent?: FailureIntent;
  decision: Decision;
  /** Reviewer's reason, kept so a rejected site is not proposed again. */
  note?: string;
}

export interface AnnotationPlan {
  kind: "callsign-annotation-plan";
  schemaVersion: 1;
  entries: PlanEntry[];
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const normalized = (text: string) => sha(text.replace(/\s+/g, " ").trim());

/** One line, no comment terminators or control characters, bounded. Empty if nothing is left. */
function cleanLabel(raw: string): string {
  let s = raw
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Strip ASCII control characters from annotation labels
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ")
    .replace(/\*\/|\/\*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (s.length > MAX_LABEL) s = `${s.slice(0, MAX_LABEL - 3)}...`;
  return s;
}

function suggestLabel(s: FailureSite): string {
  const what = s.guarded ?? (s.dependency === "unknown" ? "a call" : s.dependency);
  const how =
    s.pattern === "server-5xx-response"
      ? "answered with a 5xx"
      : s.evidence.includes("returns-message")
        ? "failed and returns a message to the caller"
        : s.handling === "log-only"
          ? "failed and was only logged"
          : "failed and was swallowed";
  return cleanLabel(
    s.pattern === "server-5xx-response" ? `${s.symbol ?? "Handler"} ${how}` : `${s.symbol ?? "Code"}: ${what} ${how}`,
  );
}

const keyOf = (s: { file: string; symbol: string | null; pattern: string; guarded: string | null }) =>
  `${s.file}|${s.symbol ?? ""}|${s.pattern}|${s.guarded ?? ""}`;

function lineTextAt(source: string, lineStarts: readonly number[], line: number): string {
  const start = lineStarts[line - 1];
  if (start === undefined) return "";
  const next = lineStarts[line];
  let end = next !== undefined ? next - 1 : source.length;
  if (next !== undefined && end > start && source.charCodeAt(end - 1) === 13) end--;
  return source.slice(start, end);
}

function snippetAt(source: string, lineStarts: readonly number[], line: number): string {
  const from = Math.max(0, line - 4);
  const to = Math.min(lineStarts.length, line + 8);
  const out: string[] = [];
  for (let i = from; i < to; i++) out.push(lineTextAt(source, lineStarts, i + 1));
  return out.join("\n");
}

export function readPlan(path: string): AnnotationPlan {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new ConfigError(`Cannot read annotation plan ${path}: ${(err as Error).message}`);
  }
  const p = raw as Partial<AnnotationPlan>;
  if (!p || p.kind !== PLAN_KIND || p.schemaVersion !== 1 || !Array.isArray(p.entries)) {
    throw new ConfigError(`${path} is not a Callsign annotation plan (schemaVersion 1)`);
  }
  for (const e of p.entries) {
    if (
      typeof e?.file !== "string" ||
      typeof e.line !== "number" ||
      typeof e.column !== "number" ||
      typeof e.fileHash !== "string" ||
      typeof e.siteHash !== "string" ||
      typeof e.label !== "string" ||
      !["pending", "accept", "reject"].includes(e.decision as string) ||
      (e.intent !== undefined && !VALID_INTENTS.includes(e.intent))
    ) {
      throw new ConfigError(`${path} has a malformed entry; regenerate it with callsign annotate --plan`);
    }
  }
  return p as AnnotationPlan;
}

/** Candidates worth a decision: primary, non-expected, and not the experimental not-ok HTTP pattern. */
export async function planAnnotations(
  loaded: LoadedConfig,
  existing: AnnotationPlan | null,
): Promise<{ plan: AnnotationPlan; skippedExperimental: number; skippedUnsupported: number; alreadyMarked: number }> {
  const report = await scanFailures(loaded);
  const previous = new Map((existing?.entries ?? []).map((e) => [e.key, e]));
  const entries: PlanEntry[] = [];
  const seen = new Set<string>();
  let skippedExperimental = 0;
  let skippedUnsupported = 0;
  let alreadyMarked = 0;
  const cache = new Map<string, string>();
  for (const s of report.sites) {
    if (s.classification !== "failure-candidate" || s.priority !== "primary") continue;
    if (s.pattern === "failed-http-request") {
      skippedExperimental++;
      continue;
    }
    let source = cache.get(s.file);
    if (source === undefined) {
      source = readFileSync(resolveInside(loaded.root, s.file, "site file"), "utf8");
      cache.set(s.file, source);
    }
    const at = locate(s.file, source, s.line, s.column);
    if (at.kind === "marked") {
      alreadyMarked++;
      continue;
    }
    // `--apply` could never write these (a one-line catch, an `else if`...): do not queue them for a review that cannot end in a mark.
    if (at.kind === "unsupported") {
      skippedUnsupported++;
      continue;
    }
    const parsedFile = parseSource(s.file, source);
    const siteHash = at.siteHash;
    const key = keyOf(s);
    // Two sites with the same key in one function would share a decision: keep them apart.
    let k = key;
    for (let n = 2; seen.has(k); n++) k = `${key}#${n}`;
    seen.add(k);
    const found = previous.get(k);
    // A decision belongs to the code it was made about: changed code needs a fresh review.
    const prev = found && found.siteHash === siteHash ? found : undefined;
    const changed = !!found && !prev && found.decision !== "pending";
    entries.push({
      key: k,
      file: s.file,
      line: s.line,
      column: s.column,
      symbol: s.symbol,
      pattern: s.pattern,
      handling: s.handling,
      confidence: s.confidence,
      dependency: s.dependency,
      guarded: s.guarded,
      reasons: s.reasons,
      fileHash: parsedFile.fileHash,
      siteHash,
      snippet: snippetAt(source, parsedFile.lineStarts, s.line),
      label: prev && prev.decision !== "pending" && prev.label ? prev.label : suggestLabel(s),
      intent: prev?.intent ?? "unspecified",
      decision: prev?.decision ?? "pending",
      ...(prev?.note ? { note: prev.note } : {}),
      ...(changed ? { note: `The code changed since it was marked ${found!.decision}; review again.` } : {}),
    });
  }
  // Remember rejections for sites the scan no longer reports, so a later change can't resurrect them silently.
  for (const e of existing?.entries ?? []) if (e.decision === "reject" && !seen.has(e.key)) entries.push(e);
  return {
    plan: { kind: PLAN_KIND, schemaVersion: 1, entries },
    skippedExperimental,
    skippedUnsupported,
    alreadyMarked,
  };
}

export function writePlan(loaded: LoadedConfig, out: string, plan: AnnotationPlan): string {
  const abs = resolveInside(loaded.root, out, "--out");
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `${JSON.stringify(plan, null, 2)}\n`);
  return abs;
}

// ---------------------------------------------------------------- locating where to write

type Located =
  | {
      kind: "insert";
      offset: number;
      indent: string;
      eol: string;
      siteHash: string /** A block comment placed inside the line (before a callback), not a line of its own. */;
      inline?: boolean;
    }
  | { kind: "marked" }
  | { kind: "unsupported"; reason: string };

/** Comments that configure the next line for a compiler, linter, formatter or coverage tool. */
const DIRECTIVE =
  /^\s*(?:\/\/|\/\*)\s*(?:@ts-(?:expect-error|ignore|nocheck|check)|eslint-(?:disable|enable)|prettier-ignore|biome-ignore|istanbul\s|c8\s|v8\s|vitest-|NOSONAR|jshint|tslint:|@flow|@jsx|@vite-ignore|webpackIgnore|webpackChunkName|#__PURE__)/i;

const isCatchCall = (n: Node) => {
  const c = n.callee as Node;
  return (
    (c.type === "MemberExpression" || c.type === "OptionalMemberExpression") &&
    c.property?.name === "catch" &&
    (n.arguments as Node[]).length >= 1
  );
};

const isStatement = (n: Node) =>
  n.type !== "BlockStatement" &&
  /(Statement|Declaration)$/.test(n.type) &&
  n.type !== "FunctionDeclaration" &&
  n.type !== "ClassDeclaration";

type Parsed = ParsedAst;

type ParsedFile = {
  ast: Parsed;
  eol: "\r\n" | "\n";
  lineStarts: readonly number[];
  fileHash: string;
  marks: readonly FailureMark[];
  /** First multi-line block directive starting on its own line, indexed by 1-based end line -> 1-based start line. */
  blockDirectiveStartsByEndLine: ReadonlyMap<number, number>;
};

/**
 * The last few parses and their derived per-file metadata, so a file is parsed and indexed once
 * however many sites in it are located and verified (locating each site, then comparing
 * before/after code, directives and marks). Failures are remembered too. Nothing mutates a cached
 * tree or its metadata.
 */
const PARSE_CACHE_SIZE = 4;
const parsed: { file: string; source: string; data?: ParsedFile; error?: unknown }[] = [];

function parseSource(file: string, source: string): ParsedFile {
  const at = parsed.findIndex((p) => p.file === file && p.source === source);
  let entry = at >= 0 ? parsed.splice(at, 1)[0]! : undefined;
  if (!entry) {
    entry = { file, source };
    try {
      const ast = parseAst(file, source);
      const eol: "\r\n" | "\n" = source.includes("\r\n") ? "\r\n" : "\n";
      const lineStarts = [0];
      for (let i = 0; i < source.length; i++) if (source[i] === "\n") lineStarts.push(i + 1);
      const comments = (ast.comments ?? []) as Node[];
      const marks = collectMarks(comments, source);
      const blockDirectiveStartsByEndLine = new Map<number, number>();
      for (const c of comments as unknown as {
        start: number;
        end: number;
        loc: { start: { line: number }; end: { line: number } };
      }[]) {
        const startLine = c.loc.start.line;
        const endLine = c.loc.end.line;
        if (
          startLine < endLine &&
          !blockDirectiveStartsByEndLine.has(endLine) &&
          DIRECTIVE.test(source.slice(c.start, c.end)) &&
          source.slice(lineStarts[startLine - 1]!, c.start).trim() === ""
        ) {
          blockDirectiveStartsByEndLine.set(endLine, startLine);
        }
      }
      entry.data = {
        ast,
        eol,
        lineStarts,
        fileHash: sha(source),
        marks,
        blockDirectiveStartsByEndLine,
      };
    } catch (err) {
      entry.error = err;
    }
  }
  parsed.unshift(entry);
  parsed.length = Math.min(parsed.length, PARSE_CACHE_SIZE);
  if (entry.error !== undefined) throw entry.error;
  return entry.data!;
}

/** Pre-order traversal pruned to subtrees whose [start, end] range contains `offset`. */
function walkAtOffset(
  node: Node,
  offset: number,
  ancestors: Node[],
  visit: (node: Node, ancestors: Node[]) => void,
): void {
  const step = (n: Node) => {
    if (typeof n.start === "number" && n.start > offset) return;
    if (typeof n.end === "number" && n.end < offset) return;
    visit(n, ancestors);
    ancestors.push(n);
    forEachChild(n, step);
    ancestors.pop();
  };
  step(node);
}

/** Where a mark for the site at (line, column) goes: inside the catch handler, or above the statement. */
export function locate(file: string, source: string, line: number, column: number): Located {
  if (languageOf(file))
    return {
      kind: "unsupported",
      reason:
        "annotate plans cover JavaScript and TypeScript; add the callsign:failure comment by hand in this language",
    };
  let parsedFile: ParsedFile;
  try {
    parsedFile = parseSource(file, source);
  } catch (err) {
    return { kind: "unsupported", reason: `file does not parse: ${(err as Error).message}` };
  }
  const { ast, eol, lineStarts, marks, blockDirectiveStartsByEndLine } = parsedFile;
  const lineStart = lineStarts[line - 1];
  if (lineStart === undefined) return { kind: "unsupported", reason: "line is outside the file" };
  const offset = lineStart + column - 1;
  const lineText = (n: number) => lineTextAt(source, lineStarts, n);
  const indentOf = (n: number) => /^[ \t]*/.exec(lineText(n))![0];

  let clause: Node | null = null;
  let catchCall: Node | null = null;
  let stmt: { node: Node } | null = null;
  let best: { node: Node; ancestors: Node[] } | null = null;
  walkAtOffset(ast.program, offset, [], (node, ancestors) => {
    if (node.type === "Program" || node.start !== offset) return;
    if (!best) best = { node, ancestors: [...ancestors] };
    if (node.type === "CatchClause" && !clause) clause = node;
    if ((node.type === "CallExpression" || node.type === "OptionalCallExpression") && isCatchCall(node) && !catchCall)
      catchCall = node;
  });
  const found = best as { node: Node; ancestors: Node[] } | null;
  if (!found) return { kind: "unsupported", reason: "site not found at its recorded position" };
  const clauseNode = clause as Node | null;
  const catchNode = catchCall as Node | null;
  const chain = [...found.ancestors, found.node];
  for (let i = chain.length - 1; i >= 0; i--) {
    const n = chain[i]!;
    if (isStatement(n)) {
      stmt = { node: n };
      break;
    }
    if (/Function|Method/.test(n.type) && n.type !== "ArrowFunctionExpression") break;
  }

  /** A mark inside the range, or directly above it (only whitespace between): the site is already marked. */
  const marked = (a: number, b: number): boolean => {
    let lo = 0;
    let hi = marks.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (marks[mid]!.start < a) lo = mid + 1;
      else hi = mid;
    }
    if (lo < marks.length && marks[lo]!.end <= b) return true;
    if (lo > 0) {
      const prev = marks[lo - 1]!;
      if (prev.end <= a && source.slice(prev.end, a).trim() === "") return true;
    }
    return false;
  };
  /**
   * Comment lines directly above `line` that tools read as applying to the next line (`@ts-expect-error`,
   * `eslint-disable-next-line`, ...). A new comment must go above them, or it would take their place.
   */
  const aboveDirectives = (line: number): number => {
    let l = line;
    while (l > 1) {
      if (DIRECTIVE.test(lineText(l - 1))) {
        l--;
        continue;
      }
      // A multi-line block directive ends on the line above, but only its first line names the tool.
      const blockStartLine = blockDirectiveStartsByEndLine.get(l - 1);
      if (blockStartLine === undefined) break;
      l = blockStartLine;
    }
    return l;
  };

  if (clauseNode) {
    const body = clauseNode.body as Node;
    if (marked(clauseNode.start, clauseNode.end)) return { kind: "marked" };
    const owner = found.ancestors[found.ancestors.length - 1];
    const hashed = normalized(
      source.slice(
        (owner?.type === "TryStatement" ? owner : clauseNode).start,
        (owner?.type === "TryStatement" ? owner : clauseNode).end,
      ),
    );
    const bodyStart = body.loc.start.line;
    const bodyEnd = (body as unknown as { loc: { end: { line: number } } }).loc.end.line;
    if (bodyEnd === bodyStart) return { kind: "unsupported", reason: "the catch handler is on one line" };
    const first = (body.body as Node[])[0];
    if (first && first.loc.start.line > bodyStart) {
      // A comment right above the first statement keeps its own line.
      return {
        kind: "insert",
        offset: lineStarts[aboveDirectives(first.loc.start.line) - 1]!,
        indent: indentOf(first.loc.start.line),
        eol,
        siteHash: hashed,
      };
    }
    if (!first) {
      const unit = indentOf(clauseNode.loc.start.line).includes("\t") ? "\t" : "  ";
      return {
        kind: "insert",
        offset: lineStarts[bodyStart]!,
        indent: indentOf(bodyStart) + unit,
        eol,
        siteHash: hashed,
      };
    }
    return { kind: "unsupported", reason: "the first statement shares a line with the opening brace" };
  }
  if (!stmt) return { kind: "unsupported", reason: "no enclosing statement to put the comment above" };
  const s = stmt.node;
  // Several `.catch()` sites in one statement would share its insertion point: put each mark inside its own call.
  if (catchNode) {
    let catches = 0;
    walk(s, [], (n) => {
      if ((n.type === "CallExpression" || n.type === "OptionalCallExpression") && isCatchCall(n)) catches++;
    });
    if (catches > 1) {
      if (marked(catchNode.start, catchNode.end)) return { kind: "marked" };
      return {
        kind: "insert",
        offset: (catchNode.arguments as Node[])[0]!.start,
        indent: "",
        eol,
        siteHash: normalized(source.slice(catchNode.start, catchNode.end)),
        inline: true,
      };
    }
  }
  if (marked(s.start, s.end)) return { kind: "marked" };
  const sLine = s.loc.start.line;
  if (source.slice(lineStarts[sLine - 1]!, s.start).trim() !== "")
    return { kind: "unsupported", reason: "the statement does not start its line" };
  return {
    kind: "insert",
    offset: lineStarts[aboveDirectives(sLine) - 1]!,
    indent: indentOf(sLine),
    eol,
    siteHash: normalized(source.slice(s.start, s.end)),
  };
}

// ---------------------------------------------------------------- applying

/** Code with every comment removed, whitespace collapsed. */
function codeOnly(file: string, source: string): string {
  const comments = ((parseSource(file, source).ast.comments ?? []) as Node[]).slice().sort((a, b) => a.start - b.start);
  const parts: string[] = [];
  let cursor = 0;
  for (const c of comments) {
    if (c.start > cursor) parts.push(source.slice(cursor, c.start));
    parts.push(" ");
    if (c.end > cursor) cursor = c.end;
  }
  if (cursor < source.length) parts.push(source.slice(cursor));
  const out = parts.join("");
  // Whitespace around punctuation is not code: an inline comment may add or remove some.
  return out
    .replace(/\s+/g, " ")
    .replace(/\s*([(),[\]{};])\s*/g, "$1")
    .trim();
}

/** The line each directive comment applies to (the next line), in order. */
function directiveTargets(file: string, source: string): string[] {
  const { ast, lineStarts } = parseSource(file, source);
  const out: string[] = [];
  for (const c of (ast.comments ?? []) as Node[]) {
    const text = source.slice(c.start, c.end);
    if (!DIRECTIVE.test(text)) continue;
    out.push(lineTextAt(source, lineStarts, (c as unknown as { loc: { end: { line: number } } }).loc.end.line + 1));
  }
  return out;
}

/** The edit changed no code, and every directive still applies to the same line. */
function sameCodeAndDirectives(file: string, before: string, after: string): boolean {
  if (codeOnly(file, before) !== codeOnly(file, after)) return false;
  const a = directiveTargets(file, before);
  const b = directiveTargets(file, after);
  return a.length === b.length && a.every((t, i) => t === b[i]);
}

export interface ApplyOutcome {
  key: string;
  file: string;
  line: number;
  label: string;
  status: "annotated" | "would-annotate" | "skipped";
  reason?: string;
}

export interface ApplyResult {
  written: boolean;
  outcomes: ApplyOutcome[];
  pending: number;
  rejected: number;
}

export function applyPlan(loaded: LoadedConfig, plan: AnnotationPlan, write: boolean): ApplyResult {
  const outcomes: ApplyOutcome[] = [];
  const accepted = plan.entries.filter((e) => e.decision === "accept");
  const byFile = new Map<string, PlanEntry[]>();
  for (const e of accepted) {
    const list = byFile.get(e.file) ?? [];
    list.push(e);
    byFile.set(e.file, list);
  }
  for (const [file, entries] of byFile) {
    const skip = (e: PlanEntry, reason: string) =>
      outcomes.push({ key: e.key, file, line: e.line, label: e.label, status: "skipped", reason });
    let abs: string;
    let source: string;
    try {
      abs = resolveInside(loaded.root, file, "plan file path");
      source = readFileSync(abs, "utf8");
    } catch (err) {
      for (const e of entries) skip(e, (err as Error).message);
      continue;
    }
    if (sha(source) !== entries[0]!.fileHash || entries.some((e) => e.fileHash !== entries[0]!.fileHash)) {
      for (const e of entries) skip(e, "the file changed since the plan was made; run callsign annotate --plan again");
      continue;
    }
    const edits: { e: PlanEntry; offset: number; text: string }[] = [];
    for (const e of entries) {
      const label = cleanLabel(e.label);
      if (label === "") {
        skip(e, "the label is empty");
        continue;
      }
      const at = locate(file, source, e.line, e.column);
      if (at.kind === "marked") skip(e, "already has a callsign:failure mark");
      else if (at.kind === "unsupported") skip(e, at.reason);
      else {
        const bracket = e.intent === "user-facing" || e.intent === "internal" ? `[${e.intent}]` : "";
        const marker = `callsign:failure${bracket}`;
        edits.push({
          e: { ...e, label },
          offset: at.offset,
          text: at.inline ? `/* ${marker} ${label} */ ` : `${at.indent}// ${marker} ${label}${at.eol}`,
        });
      }
    }
    if (edits.length === 0) continue;
    // One comment per insertion point: two accepted sites in one place would collide.
    const dedup = new Map<number, (typeof edits)[number]>();
    for (const ed of edits) {
      if (dedup.has(ed.offset)) skip(ed.e, "another accepted site shares this insertion point");
      else dedup.set(ed.offset, ed);
    }
    const sorted = [...dedup.values()].sort((a, b) => a.offset - b.offset);
    const parts: string[] = [];
    let cursor = 0;
    for (const ed of sorted) {
      parts.push(source.slice(cursor, ed.offset), ed.text);
      cursor = ed.offset;
    }
    parts.push(source.slice(cursor));
    const next = parts.join("");
    // Verify: the result parses and holds exactly the new marks.
    let ok = true;
    try {
      const before = parseSource(file, source).marks.length;
      const after = parseSource(file, next).marks.length;
      ok = after === before + sorted.length && sameCodeAndDirectives(file, source, next);
    } catch {
      ok = false;
    }
    if (!ok) {
      for (const ed of sorted) skip(ed.e, "the edited file did not verify, so it was left unchanged");
      continue;
    }
    if (write) writeFileSync(abs, next);
    for (const ed of sorted)
      outcomes.push({
        key: ed.e.key,
        file,
        line: ed.e.line,
        label: ed.e.label,
        status: write ? "annotated" : "would-annotate",
      });
  }
  return {
    written: write && outcomes.some((o) => o.status === "annotated"),
    outcomes,
    pending: plan.entries.filter((e) => e.decision === "pending").length,
    rejected: plan.entries.filter((e) => e.decision === "reject").length,
  };
}
