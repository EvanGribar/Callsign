/**
 * A small lexer, driven by a `LanguageSpec`, that splits a source file into code, comments and
 * string literals. It never fails: an unterminated string or comment simply runs to the end of
 * its line or of the file, so a file in any language can always be read for annotations.
 *
 * Its main output is a **mask**: the source with every comment blanked and every string
 * literal reduced to its quotes (`"     "`), with the same length and the same line breaks.
 * Detectors search the mask, so text inside comments and strings can never be taken for code,
 * and every offset in the mask is an offset in the source.
 */
import type { LanguageSpec, StringRule } from "./catalog.js";

export interface LexComment {
  /** Offsets of the whole comment, delimiters included. */
  start: number;
  end: number;
  /** Offset where the comment's text begins (after `//`, `#`, `/*`...). */
  bodyStart: number;
  /** The comment's text, without delimiters. */
  value: string;
  loc: { start: { line: number; column: number }; end: { line: number; column: number } };
}

export interface LexString {
  /** Offsets of the whole literal, prefix and quotes included. */
  start: number;
  end: number;
  /** Offsets of the text between the quotes. */
  contentStart: number;
  contentEnd: number;
  /** The letters before the quote (`f`, `r`, `$`, `@`...). */
  prefix: string;
  /** The opening delimiter. */
  open: string;
}

export interface Lexed {
  source: string;
  mask: string;
  comments: LexComment[];
  strings: LexString[];
  /** 1-based line and column of an offset. */
  position(offset: number): { line: number; column: number };
  /** The string literal that starts exactly at `offset`, if any. */
  stringAt(offset: number): LexString | undefined;
}

const IDENT = /[A-Za-z0-9_$]/;
const ESCAPE = /\\(?:u\{[0-9a-fA-F]+\}|x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|[0-7]{1,3}|[\s\S])/y;
const PHP_LABEL_START = /[A-Za-z_\x80-\xff]/;
const PHP_LABEL_CHAR = /[A-Za-z0-9_\x80-\xff]/;
const RUBY_REGEX_KEYWORDS = new Set([
  "if", "unless", "while", "until", "when", "then", "else", "elsif", "case",
  "return", "and", "or", "not", "in", "do", "begin", "rescue", "ensure",
  "yield", "next", "break", "raise", "fail",
]);
const REGEX_PREV = new Set(["(", "[", "{", ",", ";", ":", "?", "=", "~", "!", "<", ">", "+", "-", "*", "/", "%", "&", "|", "^"]);

export function lex(source: string, lang: LanguageSpec): Lexed {
  const comments: LexComment[] = [];
  const strings: LexString[] = [];
  const lineStarts = [0];
  for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) lineStarts.push(i + 1);
  const position = (offset: number) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo + 1, column: offset - lineStarts[lo]! + 1 };
  };

  const blocks = [...lang.block].sort((a, b) => b.open.length - a.open.length);
  const lines = [...lang.line].sort((a, b) => b.length - a.length);
  const hasLongBracket = lang.strings.some((s) => s.longBracket);
  const mask: string[] = [];
  /** Copy source[from, to) into the mask as blanks, keeping line breaks. */
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) {
      const ch = source[k]!;
      mask.push(ch === "\n" || ch === "\r" ? ch : " ");
    }
  };

  const lineEnd = (from: number) => {
    const nl = source.indexOf("\n", from);
    const end = nl < 0 ? source.length : nl;
    return source[end - 1] === "\r" ? end - 1 : end;
  };
  const atLineStart = (i: number) => i === 0 || source[i - 1] === "\n";

  const pushComment = (start: number, bodyStart: number, bodyEnd: number, end: number) => {
    const s = position(start);
    const e = position(end);
    comments.push({ start, end, bodyStart, value: source.slice(bodyStart, bodyEnd), loc: { start: { line: s.line, column: s.column - 1 }, end: { line: e.line, column: e.column - 1 } } });
    blank(start, end);
  };

  /** Lua-style long bracket at `at`: `[`, any `=`, `[`. Returns the level, or -1. */
  const longBracket = (at: number): number => {
    if (source[at] !== "[") return -1;
    let k = at + 1;
    while (source[k] === "=") k++;
    return source[k] === "[" ? k - at - 1 : -1;
  };

  /** Whether `/` at `at` is in an expression position where a Ruby regex literal can start. */
  const isRegexPosition = (at: number): boolean => {
    let p = at - 1;
    while (p >= 0 && (mask[p] === " " || mask[p] === "\t")) p--;
    if (p < 0 || mask[p] === "\n" || mask[p] === "\r") return true;
    const ch = mask[p]!;
    if (REGEX_PREV.has(ch)) return true;
    if (/[A-Za-z0-9_]/.test(ch)) {
      let start = p;
      while (start > 0 && /[A-Za-z0-9_]/.test(mask[start - 1]!)) start--;
      const before = start > 0 ? mask[start - 1] : undefined;
      if (before === "." || before === ":" || before === "@" || before === "$") return false;
      return RUBY_REGEX_KEYWORDS.has(mask.slice(start, p + 1).join(""));
    }
    return false;
  };

  /** Try to read a string literal at `i`. Returns its end, or -1. */
  const readString = (i: number): { end: number; rule: StringRule; prefix: string; contentStart: number; contentEnd: number; open: string } | null => {
    if (i > 0 && IDENT.test(source[i - 1]!)) {
      // A quote right after an identifier character starts a string only for prefixed literals,
      // which are tried from the prefix itself; `it's` in code is not a string start.
      if (source[i] === '"' || source[i] === "'" || source[i] === "`") return null;
    }
    for (const rule of lang.strings) {
      for (let p = 0; p <= 3; p++) {
        if (p > 0) {
          if (!rule.prefixes) break;
          if (i > 0 && IDENT.test(source[i - 1]!)) break;
          const pre = source.slice(i, i + p);
          if (pre.length < p || [...pre].some((c) => !rule.prefixes!.includes(c))) break;
        }
        const at = i + p;
        const prefix = source.slice(i, at);
        if (rule.heredoc) {
          if (p > 0) break;
          if (!source.startsWith("<<<", at)) continue;
          let k = at + 3;
          while (source[k] === " " || source[k] === "\t") k++;
          let quote = "";
          if (source[k] === "'" || source[k] === '"') {
            quote = source[k]!;
            k++;
          }
          const labelStart = k;
          if (k >= source.length || !PHP_LABEL_START.test(source[k]!)) continue;
          k++;
          while (k < source.length && PHP_LABEL_CHAR.test(source[k]!)) k++;
          const label = source.slice(labelStart, k);
          if (quote) {
            if (source[k] !== quote) continue;
            k++;
          }
          const openEnd = k;
          if (source[k] === "\r") k++;
          if (source[k] !== "\n") continue;
          const contentStart = k + 1;
          let lineStart = contentStart;
          while (lineStart < source.length) {
            let m = lineStart;
            while (source[m] === " " || source[m] === "\t") m++;
            if (source.startsWith(label, m)) {
              const after = m + label.length;
              if (after >= source.length || !PHP_LABEL_CHAR.test(source[after]!)) {
                return { end: after, rule, prefix, contentStart, contentEnd: lineStart, open: source.slice(at, openEnd) };
              }
            }
            const nl = source.indexOf("\n", lineStart);
            if (nl < 0) break;
            lineStart = nl + 1;
          }
          return { end: source.length, rule, prefix, contentStart, contentEnd: source.length, open: source.slice(at, openEnd) };
        }
        if (rule.regex) {
          if (p > 0) break;
          if (source[at] !== "/" || !isRegexPosition(at)) continue;
          let k = at + 1;
          let inClass = false;
          while (k < source.length) {
            const ch = source[k]!;
            if (ch === "\\") {
              if (k + 1 < source.length && source[k + 1] !== "\n" && source[k + 1] !== "\r") {
                k += 2;
                continue;
              }
              k++;
              continue;
            }
            if (ch === "\n") {
              return { end: k, rule, prefix, contentStart: at + 1, contentEnd: k, open: "/" };
            }
            if (inClass) {
              if (ch === "]") inClass = false;
              k++;
              continue;
            }
            if (ch === "[") {
              inClass = true;
              k++;
              continue;
            }
            if (ch === "/") {
              let end = k + 1;
              while (end < source.length && /[imxoensu]/.test(source[end]!)) end++;
              return { end, rule, prefix, contentStart: at + 1, contentEnd: k, open: "/" };
            }
            k++;
          }
          return { end: source.length, rule, prefix, contentStart: at + 1, contentEnd: source.length, open: "/" };
        }
        if (rule.longBracket) {
          if (p > 0) break;
          const level = longBracket(at);
          if (level < 0) continue;
          const close = `]${"=".repeat(level)}]`;
          const contentStart = at + level + 2;
          const c = source.indexOf(close, contentStart);
          const contentEnd = c < 0 ? source.length : c;
          return { end: c < 0 ? source.length : c + close.length, rule, prefix, contentStart, contentEnd, open: source.slice(at, contentStart) };
        }
        if (rule.rawHashes) {
          if (!prefix.includes("r")) continue;
          let k = at;
          while (source[k] === "#") k++;
          if (source[k] !== '"') continue;
          const close = `"${"#".repeat(k - at)}`;
          const contentStart = k + 1;
          const c = source.indexOf(close, contentStart);
          const contentEnd = c < 0 ? source.length : c;
          return { end: c < 0 ? source.length : c + close.length, rule, prefix, contentStart, contentEnd, open: source.slice(at, contentStart) };
        }
        if (!source.startsWith(rule.open, at)) continue;
        const close = rule.close ?? rule.open;
        const contentStart = at + rule.open.length;
        if (rule.char) {
          ESCAPE.lastIndex = contentStart;
          const esc = source[contentStart] === "\\" ? ESCAPE.exec(source) : null;
          let after: number;
          if (esc) after = contentStart + esc[0].length;
          else {
            const cp = source.codePointAt(contentStart);
            if (cp === undefined || source[contentStart] === "'" || source[contentStart] === "\n") continue;
            after = contentStart + (cp > 0xffff ? 2 : 1);
          }
          if (!source.startsWith(close, after)) continue;
          return { end: after + close.length, rule, prefix, contentStart, contentEnd: after, open: rule.open };
        }
        let k = contentStart;
        while (k < source.length) {
          const ch = source[k]!;
          if (rule.escapes && ch === "\\") {
            k += 2;
            continue;
          }
          if (source.startsWith(close, k)) {
            if (rule.doubled && source.startsWith(close, k + close.length)) {
              k += close.length * 2;
              continue;
            }
            return { end: k + close.length, rule, prefix, contentStart, contentEnd: k, open: rule.open };
          }
          if (ch === "\n" && !rule.multiline) return { end: k, rule, prefix, contentStart, contentEnd: k, open: rule.open };
          k++;
        }
        return { end: source.length, rule, prefix, contentStart, contentEnd: source.length, open: rule.open };
      }
    }
    return null;
  };

  let i = 0;
  outer: while (i < source.length) {
    // Block comments.
    for (const b of blocks) {
      if (b.lineStart && !atLineStart(i)) continue;
      if (!source.startsWith(b.open, i)) continue;
      let depth = 1;
      let k = i + b.open.length;
      let bodyEnd = source.length;
      let end = source.length;
      while (k < source.length) {
        if (b.lineStart) {
          if (atLineStart(k) && source.startsWith(b.close, k)) {
            bodyEnd = k;
            end = lineEnd(k);
            break;
          }
          k++;
          continue;
        }
        if (b.nested && source.startsWith(b.open, k)) {
          depth++;
          k += b.open.length;
          continue;
        }
        if (source.startsWith(b.close, k)) {
          depth--;
          if (depth === 0) {
            bodyEnd = k;
            end = k + b.close.length;
            break;
          }
          k += b.close.length;
          continue;
        }
        k++;
      }
      pushComment(i, i + b.open.length, bodyEnd, end);
      i = end;
      continue outer;
    }
    // Line comments.
    for (const open of lines) {
      if (!source.startsWith(open, i)) continue;
      const not = lang.lineNotBefore?.[open];
      if (not?.some((n) => source.startsWith(n, i + open.length))) continue;
      if (open === "#" && i > 0 && source[i - 1] === "$") continue;
      if (hasLongBracket) {
        const level = longBracket(i + open.length);
        if (level >= 0) {
          const close = `]${"=".repeat(level)}]`;
          const bodyStart = i + open.length + level + 2;
          const c = source.indexOf(close, bodyStart);
          const end = c < 0 ? source.length : c + close.length;
          pushComment(i, bodyStart, c < 0 ? source.length : c, end);
          i = end;
          continue outer;
        }
      }
      const end = lineEnd(i);
      pushComment(i, i + open.length, end, end);
      i = end;
      continue outer;
    }
    // Strings and regex literals.
    const str = readString(i);
    if (str) {
      if (str.rule.regex) {
        blank(i, str.end);
      } else {
        strings.push({ start: i, end: str.end, contentStart: str.contentStart, contentEnd: str.contentEnd, prefix: str.prefix, open: str.open });
        mask.push('"');
        blank(i + 1, str.end - 1);
        if (str.end - i > 1) mask.push('"');
      }
      i = str.end;
      continue;
    }
    mask.push(source[i]!);
    i++;
  }

  const byStart = new Map(strings.map((s) => [s.start, s]));
  return { source, mask: mask.join(""), comments, strings, position, stringAt: (offset) => byStart.get(offset) };
}

/** How a language writes string literals, for `literalValue`. */
export interface LiteralSyntax {
  /** Text inside a literal that interpolates (`#{`, `${`, `{`...). */
  interpolation?: RegExp;
  /** Prefixes that make a literal interpolate (`f` in Python, `$` in C#). */
  interpolatingPrefix?: RegExp;
  /** Openers whose literals only interpolate when `interpolation` matches (double quotes in Ruby, PHP, Kotlin). */
  interpolatingOpen?: string[];
  /** Openers whose literals only know `\\` and `\'` (single quotes in Ruby and PHP). */
  singleQuoteRaw?: string[];
}

/**
 * The value of a plain string literal, with simple escapes decoded. Null when the literal
 * interpolates (`f"..."`, `$"..."`, `"#{x}"`, `"${x}"`, `"$x"`): its text is built at run time.
 */
export function literalValue(str: LexString, source: string, syntax: LiteralSyntax): string | null {
  const raw = source.slice(str.contentStart, str.contentEnd);
  if (syntax.interpolatingPrefix && (syntax.interpolatingPrefix.test(str.prefix) || (str.open.includes("$") && syntax.interpolatingPrefix.test("$")))) {
    return null;
  }
  const unescapedForInterp = syntax.singleQuoteRaw?.includes(str.open) ? raw : raw.replace(/\\[\s\S]/g, "");
  if (syntax.interpolation && (!syntax.interpolatingOpen || syntax.interpolatingOpen.includes(str.open)) && syntax.interpolation.test(unescapedForInterp)) {
    return null;
  }
  if (syntax.singleQuoteRaw?.includes(str.open)) return raw.replace(/\\([\\'])/g, "$1");
  if (str.open.startsWith("@")) return raw.replaceAll('""', '"');
  if (/[rR]/.test(str.prefix) || str.open === "`" || str.open.startsWith("[")) return raw;
  const escapes = syntax.interpolation?.source.includes("#")
    ? /\\(n|t|r|0|\\|"|'|`|\$|#|u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2})/g
    : /\\(n|t|r|0|\\|"|'|`|\$|u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2})/g;
  return raw.replace(escapes, (_, e: string) => {
    switch (e[0]) {
      case "n":
        return "\n";
      case "t":
        return "\t";
      case "r":
        return "\r";
      case "0":
        return "\0";
      case "u":
        return String.fromCodePoint(parseInt(e.startsWith("u{") ? e.slice(2, -1) : e.slice(1), 16));
      case "x":
        return String.fromCharCode(parseInt(e.slice(1), 16));
      default:
        return e;
    }
  });
}
