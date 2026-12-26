/**
 * Helpers that read the lexer's mask: brackets, names, argument lists and statement ends. The
 * mask has no comments and no string contents, so a bracket or a keyword found here is code.
 */

const OPENERS: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
const CLOSERS = new Set([")", "]", "}"]);

export const isIdentStart = (ch: string | undefined) => ch !== undefined && /[\p{L}_]/u.test(ch);
const isIdent = (ch: string | undefined) => ch !== undefined && /[\p{L}\p{N}_]/u.test(ch);

/** `i` is at an opening bracket: the offset just after its matching close, or -1. */
export function closeOf(mask: string, i: number): number {
  const stack: string[] = [];
  for (let k = i; k < mask.length; k++) {
    const ch = mask[k]!;
    if (OPENERS[ch]) stack.push(OPENERS[ch]!);
    else if (CLOSERS.has(ch)) {
      if (stack.pop() !== ch) return -1;
      if (stack.length === 0) return k + 1;
    }
  }
  return -1;
}

/** `i` is at `<`: the offset after the matching `>` of a generic argument list, or -1. */
export function closeAngle(mask: string, i: number): number {
  let depth = 0;
  for (let k = i; k < mask.length; k++) {
    const ch = mask[k]!;
    if (ch === "<") depth++;
    else if (ch === ">") {
      depth--;
      if (depth === 0) return k + 1;
    } else if (!/[\w\s.,?\[\]:@*&]/.test(ch)) return -1;
  }
  return -1;
}

export function skipSpaces(mask: string, i: number, newlines = false): number {
  while (i < mask.length && (mask[i] === " " || mask[i] === "\t" || (newlines && (mask[i] === "\n" || mask[i] === "\r")))) i++;
  return i;
}

/** Trim blanks (including newlines) from both ends of [s, e). */
export function trim(mask: string, s: number, e: number): [number, number] {
  while (s < e && /\s/.test(mask[s]!)) s++;
  while (e > s && /\s/.test(mask[e - 1]!)) e--;
  return [s, e];
}

/**
 * A (possibly qualified) name at `i`: `Foo`, `pkg.Foo`, `A::B`, `\App\Errors\Foo`. `sep` lists
 * the separators the language uses. Returns the name as written (no spaces) and its end.
 */
export function readName(mask: string, i: number, seps: string[]): { name: string; end: number } | null {
  let k = i;
  let name = "";
  for (const sep of seps) {
    if (sep !== "." && mask.startsWith(sep, k)) {
      name += sep;
      k += sep.length;
      break;
    }
  }
  if (!isIdentStart(mask[k])) return null;
  for (;;) {
    const s = k;
    while (isIdent(mask[k])) k++;
    name += mask.slice(s, k);
    const sep = seps.find((p) => mask.startsWith(p, k) && isIdentStart(mask[k + p.length]));
    if (!sep) break;
    name += sep;
    k += sep.length;
  }
  return { name, end: k };
}

/** The last segment of a qualified name: `pkg.errors.NotFound` -> `NotFound`. */
export function lastSegment(name: string): string {
  const m = /([\p{L}_][\p{L}\p{N}_]*)$/u.exec(name);
  return m ? m[1]! : name;
}

/** True when the keyword at [i, i+len) stands alone (not part of a longer name or a member access). */
export function standsAlone(mask: string, i: number, len: number, before = /[\w.$@:]/): boolean {
  const prev = mask[i - 1];
  return (prev === undefined || !before.test(prev)) && !isIdent(mask[i + len]);
}

export interface ValueEndOptions {
  /** A newline at depth 0 ends the value (Python, Ruby, Go, Kotlin), unless the line is continued. */
  newline: boolean;
  /** A comma at depth 0 ends the value. */
  comma?: boolean;
  /** A ternary `:` at depth 0 ends the value (C#, PHP, Java). */
  colon?: boolean;
  /** Words that end the value at depth 0: Python `from`, Ruby `if`/`unless`. */
  stopWords?: string[];
}

/**
 * `end`, or the offset of the line-continuation backslash just before it. In
 * `raise ArgumentError, "bad" \` + newline + `unless ok`, the backslash belongs to the statement: a
 * wrap that kept it would put `\)` in the source.
 */
function beforeContinuation(mask: string, s: number, end: number): number {
  let k = end;
  for (;;) {
    let p = k - 1;
    while (p >= s && /\s/.test(mask[p]!)) p--;
    if (p < s || mask[p] !== "\\" || p === k - 1) return k;
    k = p;
  }
}

/** The end of a value that starts at `s`: the first statement end at bracket depth 0. */
export function valueEnd(mask: string, s: number, opts: ValueEndOptions): number {
  let depth = 0;
  let ternary = 0;
  for (let k = s; k < mask.length; k++) {
    const ch = mask[k]!;
    if (ch === '"') {
      // A literal is its quotes with blanks between them: skip it, so its line breaks end nothing.
      const close = mask.indexOf('"', k + 1);
      if (close > 0 && mask.slice(k + 1, close).trim() === "") k = close;
    } else if (OPENERS[ch]) depth++;
    else if (CLOSERS.has(ch)) {
      if (depth === 0) return k;
      depth--;
    } else if (depth === 0) {
      if (ch === ";") return k;
      if (opts.comma && ch === ",") return k;
      if (opts.colon) {
        if (ch === "?") {
          const prev = mask[k - 1];
          const next = mask[k + 1];
          if (
            prev !== "?" &&
            next !== "?" &&
            next !== "." &&
            next !== "[" &&
            next !== ":" &&
            next !== ">" &&
            next !== "," &&
            !(next === "-" && mask[k + 2] === ">")
          ) {
            ternary++;
          }
        } else if (ch === ":" && mask[k - 1] !== ":" && mask[k + 1] !== ":" && mask[k - 1] !== "?") {
          if (ternary > 0) ternary--;
          else return k;
        }
      }
      if (opts.newline && ch === "\n") {
        // A backslash, or a trailing operator, continues the line.
        let p = k - 1;
        while (p >= s && (mask[p] === " " || mask[p] === "\t" || mask[p] === "\r")) p--;
        if (p >= s && (mask[p] === "\\" || mask[p] === "," || mask[p] === "+")) continue;
        return k;
      }
      if (opts.stopWords && isIdentStart(ch) && !isIdent(mask[k - 1])) {
        for (const w of opts.stopWords) {
          if (mask.startsWith(w, k) && !isIdent(mask[k + w.length]) && /\s/.test(mask[k - 1] ?? "")) return beforeContinuation(mask, s, k);
        }
      }
    }
  }
  return mask.length;
}

/** Ranges of the top-level, comma-separated items in [s, e), trimmed. Empty items are dropped. */
export function splitTop(mask: string, s: number, e: number): [number, number][] {
  const out: [number, number][] = [];
  let depth = 0;
  let from = s;
  for (let k = s; k < e; k++) {
    const ch = mask[k]!;
    if (OPENERS[ch]) depth++;
    else if (CLOSERS.has(ch)) depth--;
    else if (ch === "," && depth === 0) {
      const r = trim(mask, from, k);
      if (r[1] > r[0]) out.push(r);
      from = k + 1;
    }
  }
  const r = trim(mask, from, e);
  if (r[1] > r[0]) out.push(r);
  return out;
}

/** The 0-based start of the line holding `offset`. */
export function lineStartOf(text: string, offset: number): number {
  return text.lastIndexOf("\n", offset - 1) + 1;
}

/** The indentation (in columns, tab = 8) of the line starting at `start`. */
export function indentAt(text: string, start: number): number {
  let n = 0;
  for (let k = start; k < text.length; k++) {
    if (text[k] === " ") n++;
    else if (text[k] === "\t") n += 8 - (n % 8);
    else break;
  }
  return n;
}

/** Every identifier written in code (the mask), for picking a free name. */
export function identifiersIn(mask: string): Set<string> {
  return new Set(mask.match(/[\p{L}_][\p{L}\p{N}_]*/gu) ?? []);
}
