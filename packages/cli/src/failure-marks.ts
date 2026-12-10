/**
 * Explicit failure annotations: a developer or agent marks a place where an actionable failure
 * happens, with a comment that needs no detector and no runtime code:
 *
 *   // callsign:failure Invoice sync could not reach Stripe
 *
 * `callsign generate` writes the identifier into the comment (`// callsign:failure APP-1A2B3C4D ...`),
 * the registry records it as a `failure-site`, and the code then follows the same lifecycle as an
 * error code: never reused, retired when the comment is removed, kept in release manifests.
 * The text after the identifier is a label that tells two marks in one function apart.
 */
import { CODE_PATTERN } from "./ids.js";
import type { Node } from "./ast.js";

/** The registry `type` of an explicitly marked failure. */
export const FAILURE_SITE = "failure-site";
/** The registry `kind` of an explicit mark. */
export const MARK_KIND = "annotation";

const MARK = /^(\s*\*?\s*)callsign:failure\b(?:[ \t]+([A-Z][A-Z0-9]{1,9}-[0-9A-F]{8})\b)?[ \t]*(.*)$/;
const MAX_LABEL = 120;

export interface FailureMark {
  /** Offsets of the whole comment, delimiters included. */
  start: number;
  end: number;
  line: number;
  column: number;
  code: string | null;
  codeStart: number | null;
  codeEnd: number | null;
  /** Where `generate` inserts a new identifier (just after the marker). */
  insertAt: number;
  /** Text after the marker and identifier, or null. Stored in the registry as `message`. */
  label: string | null;
  /** Offset used to find the enclosing function. */
  anchor: number;
}

/**
 * Marks in the comments of a parsed file. Only the first line of a comment counts, and the marker
 * must start the comment, so prose that mentions `callsign:failure` is never a mark.
 */
export function collectMarks(comments: Node[], source: string): FailureMark[] {
  const out: FailureMark[] = [];
  for (const c of comments) {
    const value = c.value as string;
    const bodyStart = c.start + 2;
    const firstLine = value.split(/\r?\n/, 1)[0]!;
    const m = MARK.exec(firstLine);
    if (!m) continue;
    const markerAt = bodyStart + m[1]!.length;
    const markerEnd = markerAt + "callsign:failure".length;
    let codeStart: number | null = null;
    let codeEnd: number | null = null;
    if (m[2]) {
      codeStart = source.indexOf(m[2], markerEnd);
      codeEnd = codeStart + m[2].length;
    }
    let label = (m[3] ?? "").replace(/\*\/\s*$/, "").replace(/\s+/g, " ").trim();
    if (label.length > MAX_LABEL) label = `${label.slice(0, MAX_LABEL - 3)}...`;
    out.push({
      start: c.start,
      end: c.end,
      line: c.loc.start.line,
      column: c.loc.start.column + 1,
      code: m[2] && CODE_PATTERN.test(m[2]) ? m[2] : null,
      codeStart: m[2] ? codeStart : null,
      codeEnd: m[2] ? codeEnd : null,
      insertAt: markerEnd,
      label: label === "" ? null : label,
      anchor: c.start,
    });
  }
  return out;
}

/** The nodes from the root down to the innermost one that contains `pos`. */
export function ancestorsAt(root: Node, pos: number): Node[] {
  const path: Node[] = [];
  let node: Node | undefined = root;
  while (node) {
    path.push(node);
    let next: Node | undefined;
    for (const key of Object.keys(node)) {
      if (key === "loc" || key === "extra" || key.endsWith("Comments")) continue;
      const value = node[key];
      const list = Array.isArray(value) ? value : [value];
      for (const child of list) {
        if (child && typeof child === "object" && typeof child.type === "string" && child.start <= pos && pos < child.end) next = child as Node;
      }
    }
    node = next;
  }
  return path;
}
