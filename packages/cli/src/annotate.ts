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
import { parse } from "@babel/parser";
import { walk, type Node } from "./ast.js";
import { resolveInside } from "./boundary.js";
import type { LoadedConfig } from "./config.js";
import { ConfigError } from "./config.js";
import { collectMarks } from "./failure-marks.js";
import { scanFailures, type FailureSite } from "./failures.js";
import { pluginsFor, RECOVERABLE } from "./scan.js";

export const PLAN_KIND = "callsign-annotation-plan";
export const DEFAULT_PLAN = ".callsign/annotation-plan.json";
const MAX_LABEL = 120;

export type Decision = "pending" | "accept" | "reject";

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
  /** The code around the site, for the reviewer. */
  snippet: string;
  /** Edit this, or leave it. It becomes the text after `// callsign:failure`. */
  label: string;
  decision: Decision;
  /** Reviewer's reason, kept so a rejected site is not proposed again. */
  note?: string;
}

export interface AnnotationPlan {
  kind: typeof PLAN_KIND;
  schemaVersion: 1;
  entries: PlanEntry[];
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** One line, no comment terminators or control characters, bounded. Empty if nothing is left. */
export function cleanLabel(raw: string): string {
  // eslint-disable-next-line no-control-regex
  let s = raw.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\*\/|\/\*/g, " ").replace(/\s+/g, " ").trim();
  if (s.length > MAX_LABEL) s = `${s.slice(0, MAX_LABEL - 3)}...`;
  return s;
}

function suggestLabel(s: FailureSite): string {
  const what = s.guarded ?? (s.dependency === "unknown" ? "a call" : s.dependency);
  const how = s.pattern === "server-5xx-response" ? "answered with a 5xx" : s.handling === "log-only" ? "failed and was only logged" : "failed and was swallowed";
  return cleanLabel(s.pattern === "server-5xx-response" ? `${s.symbol ?? "Handler"} ${how}` : `${s.symbol ?? "Code"}: ${what} ${how}`);
}

const keyOf = (s: { file: string; symbol: string | null; pattern: string; guarded: string | null }) => `${s.file}|${s.symbol ?? ""}|${s.pattern}|${s.guarded ?? ""}`;

function snippetAt(source: string, line: number): string {
  const lines = source.split(/\r?\n/);
  return lines.slice(Math.max(0, line - 4), Math.min(lines.length, line + 8)).join("\n");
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
    if (typeof e?.file !== "string" || typeof e.line !== "number" || typeof e.column !== "number" || typeof e.fileHash !== "string" || typeof e.label !== "string" || !["pending", "accept", "reject"].includes(e.decision as string)) {
      throw new ConfigError(`${path} has a malformed entry; regenerate it with callsign annotate --plan`);
    }
  }
  return p as AnnotationPlan;
}

/** Candidates worth a decision: primary, non-expected, and not the experimental not-ok HTTP pattern. */
export async function planAnnotations(loaded: LoadedConfig, existing: AnnotationPlan | null): Promise<{ plan: AnnotationPlan; skippedExperimental: number; alreadyMarked: number }> {
  const report = await scanFailures(loaded);
  const previous = new Map((existing?.entries ?? []).map((e) => [e.key, e]));
  const entries: PlanEntry[] = [];
  const seen = new Set<string>();
  let skippedExperimental = 0;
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
    if (locate(s.file, source, s.line, s.column).kind === "marked") {
      alreadyMarked++;
      continue;
    }
    const key = keyOf(s);
    // Two sites with the same key in one function would share a decision: keep them apart.
    let k = key;
    for (let n = 2; seen.has(k); n++) k = `${key}#${n}`;
    seen.add(k);
    const prev = previous.get(k);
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
      fileHash: sha(source),
      snippet: snippetAt(source, s.line),
      label: prev && prev.decision !== "pending" && prev.label ? prev.label : suggestLabel(s),
      decision: prev?.decision ?? "pending",
      ...(prev?.note ? { note: prev.note } : {}),
    });
  }
  // Remember rejections for sites the scan no longer reports, so a later change can't resurrect them silently.
  for (const e of existing?.entries ?? []) if (e.decision === "reject" && !seen.has(e.key)) entries.push(e);
  return { plan: { kind: PLAN_KIND, schemaVersion: 1, entries }, skippedExperimental, alreadyMarked };
}

export function writePlan(loaded: LoadedConfig, out: string, plan: AnnotationPlan): string {
  const abs = resolveInside(loaded.root, out, "--out");
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `${JSON.stringify(plan, null, 2)}\n`);
  return abs;
}

// ---------------------------------------------------------------- locating where to write

type Located =
  | { kind: "insert"; offset: number; indent: string; eol: string }
  | { kind: "marked" }
  | { kind: "unsupported"; reason: string };

const isStatement = (n: Node) => n.type !== "BlockStatement" && /(Statement|Declaration)$/.test(n.type) && n.type !== "FunctionDeclaration" && n.type !== "ClassDeclaration";

function parseSource(file: string, source: string) {
  const ast = parse(source, { sourceType: "unambiguous", plugins: pluginsFor(file), errorRecovery: true }) as unknown as { program: Node; errors?: { reasonCode?: string }[]; comments?: Node[] };
  const fatal = (ast.errors ?? []).find((e) => !RECOVERABLE.has(e.reasonCode ?? ""));
  if (fatal) throw fatal;
  return ast;
}

/** Where a mark for the site at (line, column) goes: inside the catch handler, or above the statement. */
export function locate(file: string, source: string, line: number, column: number): Located {
  let ast;
  try {
    ast = parseSource(file, source);
  } catch (err) {
    return { kind: "unsupported", reason: `file does not parse: ${(err as Error).message}` };
  }
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lineStarts = [0];
  for (let i = 0; i < source.length; i++) if (source[i] === "\n") lineStarts.push(i + 1);
  const lineStart = lineStarts[line - 1];
  if (lineStart === undefined) return { kind: "unsupported", reason: "line is outside the file" };
  const offset = lineStart + column - 1;
  const lineText = (n: number) => source.slice(lineStarts[n - 1]!, (lineStarts[n] ?? source.length + 1) - 1).replace(/\r$/, "");
  const indentOf = (n: number) => /^[ \t]*/.exec(lineText(n))![0];

  let clause: Node | null = null;
  let stmt: { node: Node } | null = null;
  let best: { node: Node; ancestors: Node[] } | null = null;
  walk(ast.program, [], (node, ancestors) => {
    if (node.start !== offset) return;
    if (!best) best = { node, ancestors: [...ancestors] };
    if (node.type === "CatchClause" && !clause) clause = node;
  });
  const found = best as { node: Node; ancestors: Node[] } | null;
  if (!found) return { kind: "unsupported", reason: "site not found at its recorded position" };
  const clauseNode = clause as Node | null;
  const chain = [...found.ancestors, found.node];
  for (let i = chain.length - 1; i >= 0; i--) {
    const n = chain[i]!;
    if (isStatement(n)) {
      stmt = { node: n };
      break;
    }
    if (/Function|Method/.test(n.type) && n.type !== "ArrowFunctionExpression") break;
  }

  const marksIn = (a: number, b: number) => collectMarks((ast.comments ?? []) as Node[], source).some((m) => m.start >= a && m.end <= b);

  if (clauseNode) {
    const body = clauseNode.body as Node;
    if (marksIn(clauseNode.start, clauseNode.end)) return { kind: "marked" };
    const bodyStart = body.loc.start.line;
    const bodyEnd = (body as unknown as { loc: { end: { line: number } } }).loc.end.line;
    if (bodyEnd === bodyStart) return { kind: "unsupported", reason: "the catch handler is on one line" };
    const first = (body.body as Node[])[0];
    if (first && first.loc.start.line > bodyStart) {
      // A comment right above the first statement keeps its own line.
      return { kind: "insert", offset: lineStarts[first.loc.start.line - 1]!, indent: indentOf(first.loc.start.line), eol };
    }
    if (!first) {
      const unit = indentOf(clauseNode.loc.start.line).includes("\t") ? "\t" : "  ";
      return { kind: "insert", offset: lineStarts[bodyStart]!, indent: indentOf(bodyStart) + unit, eol };
    }
    return { kind: "unsupported", reason: "the first statement shares a line with the opening brace" };
  }
  if (!stmt) return { kind: "unsupported", reason: "no enclosing statement to put the comment above" };
  const s = stmt.node;
  if (marksIn(s.start, s.end)) return { kind: "marked" };
  const sLine = s.loc.start.line;
  if (source.slice(lineStarts[sLine - 1]!, s.start).trim() !== "") return { kind: "unsupported", reason: "the statement does not start its line" };
  return { kind: "insert", offset: lineStarts[sLine - 1]!, indent: indentOf(sLine), eol };
}

// ---------------------------------------------------------------- applying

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
    const skip = (e: PlanEntry, reason: string) => outcomes.push({ key: e.key, file, line: e.line, label: e.label, status: "skipped", reason });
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
        edits.push({ e: { ...e, label }, offset: at.offset, text: `${at.indent}// callsign:failure ${label}${at.eol}` });
      }
    }
    if (edits.length === 0) continue;
    // One comment per insertion point: two accepted sites in one place would collide.
    const dedup = new Map<number, (typeof edits)[number]>();
    for (const ed of edits) {
      if (dedup.has(ed.offset)) skip(ed.e, "another accepted site shares this insertion point");
      else dedup.set(ed.offset, ed);
    }
    const sorted = [...dedup.values()].sort((a, b) => b.offset - a.offset);
    let next = source;
    for (const ed of sorted) next = next.slice(0, ed.offset) + ed.text + next.slice(ed.offset);
    // Verify: the result parses and holds exactly the new marks.
    let ok = true;
    try {
      const before = collectMarks((parseSource(file, source).comments ?? []) as Node[], source).length;
      const after = collectMarks((parseSource(file, next).comments ?? []) as Node[], next).length;
      ok = after === before + sorted.length;
    } catch {
      ok = false;
    }
    if (!ok) {
      for (const ed of sorted) skip(ed.e, "the edited file did not verify, so it was left unchanged");
      continue;
    }
    if (write) writeFileSync(abs, next);
    for (const ed of sorted.reverse()) outcomes.push({ key: ed.e.key, file, line: ed.e.line, label: ed.e.label, status: write ? "annotated" : "would-annotate" });
  }
  return {
    written: write && outcomes.some((o) => o.status === "annotated"),
    outcomes,
    pending: plan.entries.filter((e) => e.decision === "pending").length,
    rejected: plan.entries.filter((e) => e.decision === "reject").length,
  };
}
