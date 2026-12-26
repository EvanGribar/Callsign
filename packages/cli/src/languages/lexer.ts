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

const ESCAPE = /\\(?:u\{[0-9a-fA-F]+\}|x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|[0-7]{1,3}|[\s\S])/y;
const PHP_LABEL_START = /[A-Za-z_\x80-\xff]/;
const PHP_LABEL_CHAR = /[A-Za-z0-9_\x80-\xff]/;
const RUBY_REGEX_KEYWORDS = new Set([
  "if", "unless", "while", "until", "when", "then", "else", "elsif", "case",
  "return", "and", "or", "not", "in", "do", "begin", "rescue", "ensure",
  "yield", "next", "break", "raise", "fail",
]);
const REGEX_PREV = new Set(["(", "[", "{", ",", ";", ":", "?", "=", "~", "!", "<", ">", "+", "-", "*", "/", "%", "&", "|", "^"]);

const TRIG_BLOCK = 1;
const TRIG_LINE = 2;
const TRIG_STR_OPEN = 4;
const TRIG_STR_PREFIX = 8;
const TRIG_AFTER_PREFIX = 16;
const TRIG_NEWLINE = 32;

const PERCENT_OPEN = /%([qQwWiIrxs]?)([(\[{<|!\/^~])/y;
const PERCENT_CLOSE: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">" };

/** Longest embedded code, and deepest nesting of literals in it, that is followed; past it the literal ends at its quote. */
const MAX_INTERPOLATION = 10_000;
const MAX_INTERPOLATION_DEPTH = 16;
/** Unclosed literals followed per file before giving up: valid source has almost none, and each one costs a long scan. */
const MAX_UNCLOSED_INTERPOLATIONS = 500;
const MAX_UNCLOSED_PERCENT = 8;

interface CompiledBlock {
  open: string;
  openCode: number;
  close: string;
  closeCode: number;
  nested: boolean;
  lineStart: boolean;
}

interface CompiledLine {
  open: string;
  openCode: number;
  notBefore: string[] | undefined;
  isHash: boolean;
}

interface CompiledStringRule {
  rule: StringRule;
  open: string;
  openCode: number;
  close: string;
  closeCode: number;
  escapes: boolean;
  doubled: boolean;
  multiline: boolean;
  char: boolean;
  rawHashes: boolean;
  longBracket: boolean;
  heredoc: "php" | "ruby" | null;
  regex: boolean;
  percent: boolean;
  interpolation: string | null;
  interpolationPrefix: RegExp | null;
  hasPrefixes: boolean;
  prefixAscii: Uint8Array | null;
  prefixHasNonAscii: boolean;
}

interface PendingHeredoc {
  label: string;
  allowIndent: boolean;
}

interface CompiledLanguage {
  blocks: CompiledBlock[];
  lines: CompiledLine[];
  strings: CompiledStringRule[];
  hasLongBracket: boolean;
  triggers: Uint8Array;
  nonAsciiBlock: boolean;
  nonAsciiLine: boolean;
  nonAsciiString: boolean;
  hasNonAsciiTrigger: boolean;
}

const COMPILED_CACHE = new WeakMap<LanguageSpec, CompiledLanguage>();

function isIdentCode(c: number): boolean {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 36;
}

function compileLanguage(lang: LanguageSpec): CompiledLanguage {
  const triggers = new Uint8Array(128);
  let nonAsciiBlock = false;
  let nonAsciiLine = false;
  let nonAsciiString = false;

  const blocks: CompiledBlock[] = [...lang.block]
    .sort((a, b) => b.open.length - a.open.length)
    .map((b) => {
      const openCode = b.open.length > 0 ? b.open.charCodeAt(0) : -1;
      if (openCode >= 0 && openCode < 128) triggers[openCode]! |= TRIG_BLOCK;
      else nonAsciiBlock = true;
      return {
        open: b.open,
        openCode,
        close: b.close,
        closeCode: b.close.length > 0 ? b.close.charCodeAt(0) : -1,
        nested: Boolean(b.nested),
        lineStart: Boolean(b.lineStart),
      };
    });

  const lines: CompiledLine[] = [...lang.line]
    .sort((a, b) => b.length - a.length)
    .map((open) => {
      const openCode = open.length > 0 ? open.charCodeAt(0) : -1;
      if (openCode >= 0 && openCode < 128) triggers[openCode]! |= TRIG_LINE;
      else nonAsciiLine = true;
      return {
        open,
        openCode,
        notBefore: lang.lineNotBefore?.[open],
        isHash: open === "#",
      };
    });

  let hasLongBracket = false;
  const strings: CompiledStringRule[] = lang.strings.map((rule) => {
    const close = rule.close ?? rule.open;
    const openCode = rule.open.length > 0 ? rule.open.charCodeAt(0) : -1;
    const closeCode = close.length > 0 ? close.charCodeAt(0) : -1;
    const heredoc: "php" | "ruby" | null = rule.heredoc === true ? "php" : rule.heredoc || null;
    if (heredoc === "ruby") {
      triggers[10]! |= TRIG_NEWLINE;
    }
    if (rule.longBracket) {
      hasLongBracket = true;
      triggers[91]! |= TRIG_STR_OPEN; // '['
    } else if (!rule.rawHashes) {
      if (openCode >= 0 && openCode < 128) triggers[openCode]! |= TRIG_STR_OPEN;
      else nonAsciiString = true;
    }

    let prefixAscii: Uint8Array | null = null;
    let prefixHasNonAscii = false;
    const hasPrefixes = Boolean(rule.prefixes);
    if (rule.prefixes) {
      prefixAscii = new Uint8Array(128);
      for (let j = 0; j < rule.prefixes.length; j++) {
        const c = rule.prefixes.charCodeAt(j);
        if (c < 128) {
          prefixAscii[c] = 1;
          triggers[c]! |= TRIG_STR_PREFIX | TRIG_AFTER_PREFIX;
        } else {
          prefixHasNonAscii = true;
          nonAsciiString = true;
        }
      }
      if (rule.rawHashes) {
        triggers[35]! |= TRIG_AFTER_PREFIX; // '#'
        triggers[34]! |= TRIG_AFTER_PREFIX; // '"'
      } else if (openCode >= 0 && openCode < 128) {
        triggers[openCode]! |= TRIG_AFTER_PREFIX;
      }
    }

    return {
      rule,
      open: rule.open,
      openCode,
      close,
      closeCode,
      escapes: Boolean(rule.escapes),
      doubled: Boolean(rule.doubled),
      multiline: Boolean(rule.multiline),
      char: Boolean(rule.char),
      rawHashes: Boolean(rule.rawHashes),
      longBracket: Boolean(rule.longBracket),
      heredoc,
      regex: Boolean(rule.regex),
      percent: Boolean(rule.percent),
      interpolation: rule.interpolation?.open ?? null,
      interpolationPrefix: rule.interpolation?.prefix ?? null,
      hasPrefixes,
      prefixAscii,
      prefixHasNonAscii,
    };
  });

  return {
    blocks,
    lines,
    strings,
    hasLongBracket,
    triggers,
    nonAsciiBlock,
    nonAsciiLine,
    nonAsciiString,
    hasNonAsciiTrigger: nonAsciiBlock || nonAsciiLine || nonAsciiString,
  };
}

function getCompiled(lang: LanguageSpec): CompiledLanguage {
  let compiled = COMPILED_CACHE.get(lang);
  if (!compiled) {
    compiled = compileLanguage(lang);
    COMPILED_CACHE.set(lang, compiled);
  }
  return compiled;
}

export function lex(source: string, lang: LanguageSpec): Lexed {
  const len = source.length;
  const compiled = getCompiled(lang);
  const { blocks, lines, strings: stringRules, hasLongBracket, triggers, nonAsciiBlock, nonAsciiLine, nonAsciiString, hasNonAsciiTrigger } = compiled;

  const comments: LexComment[] = [];
  const strings: LexString[] = [];
  const lineStarts = [0];
  for (let i = 0; i < len; i++) if (source.charCodeAt(i) === 10) lineStarts.push(i + 1);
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

  const mask: string[] = [];
  /** Copy source[from, to) into the mask as blanks, keeping line breaks. */
  const blank = (from: number, to: number) => {
    let runStart = from;
    for (let k = from; k < to; k++) {
      const c = source.charCodeAt(k);
      if (c === 10 || c === 13) {
        if (k > runStart) mask.push(" ".repeat(k - runStart));
        mask.push(c === 10 ? "\n" : "\r");
        runStart = k + 1;
      }
    }
    if (to > runStart) mask.push(" ".repeat(to - runStart));
  };

  const lineEnd = (from: number) => {
    const nl = source.indexOf("\n", from);
    const end = nl < 0 ? len : nl;
    return end > 0 && source.charCodeAt(end - 1) === 13 ? end - 1 : end;
  };
  const atLineStart = (i: number) => i === 0 || source.charCodeAt(i - 1) === 10;

  const pushComment = (start: number, bodyStart: number, bodyEnd: number, end: number) => {
    const s = position(start);
    const e = position(end);
    comments.push({ start, end, bodyStart, value: source.slice(bodyStart, bodyEnd), loc: { start: { line: s.line, column: s.column - 1 }, end: { line: e.line, column: e.column - 1 } } });
    blank(start, end);
  };

  /** Lua-style long bracket at `at`: `[`, any `=`, `[`. Returns the level, or -1. */
  const longBracket = (at: number): number => {
    if (at >= len || source.charCodeAt(at) !== 91) return -1;
    let k = at + 1;
    while (k < len && source.charCodeAt(k) === 61) k++;
    return k < len && source.charCodeAt(k) === 91 ? k - at - 1 : -1;
  };

  const pendingHeredocs: PendingHeredoc[] = [];

  /** Walk backwards over the already-lexed mask (including unflushed plain text before `at`). */
  const prevMaskScanner = (at: number) => {
    let inPlain = true;
    let plainPos = at - 1;
    let chunkIdx = mask.length - 1;
    let chunkPos = chunkIdx >= 0 ? mask[chunkIdx]!.length - 1 : -1;

    return (): number => {
      if (inPlain) {
        if (plainPos >= plainStart) return source.charCodeAt(plainPos--);
        inPlain = false;
      }
      while (chunkIdx >= 0) {
        if (chunkPos >= 0) return mask[chunkIdx]!.charCodeAt(chunkPos--);
        chunkIdx--;
        chunkPos = chunkIdx >= 0 ? mask[chunkIdx]!.length - 1 : -1;
      }
      return -1;
    };
  };

  /** Whether `/` at `at` is in an expression position where a Ruby regex literal can start. */
  const isRegexPosition = (at: number): boolean => {
    const prevCode = prevMaskScanner(at);
    let c = prevCode();
    while (c === 32 || c === 9) c = prevCode();
    if (c < 0 || c === 10 || c === 13) return true;
    const ch = String.fromCharCode(c);
    if (REGEX_PREV.has(ch)) return true;
    if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95) {
      let word = ch;
      let prev = prevCode();
      while ((prev >= 97 && prev <= 122) || (prev >= 65 && prev <= 90) || (prev >= 48 && prev <= 57) || prev === 95) {
        word = String.fromCharCode(prev) + word;
        prev = prevCode();
      }
      if (prev === 46 || prev === 58 || prev === 64 || prev === 36) return false;
      return RUBY_REGEX_KEYWORDS.has(word);
    }
    return false;
  };

  let unclosedPercent = 0;

  /** End of the Ruby percent literal at `at` (`%(...)`, `%w[...]`), or -1 when `%` is an operator there. */
  const percentLiteralEnd = (at: number): number => {
    if (unclosedPercent >= MAX_UNCLOSED_PERCENT) return -1;
    PERCENT_OPEN.lastIndex = at;
    const m = PERCENT_OPEN.exec(source);
    if (!m) return -1;
    const kind = m[1]!;
    // After a name, `x %w[a b]` passes a literal, while `x %(y)` could be a remainder.
    if (!isRegexPosition(at)) {
      const before = /(\w+)[ \t]+$/.exec(source.slice(Math.max(0, at - 80), at))?.[1];
      if (kind === "" || before === undefined || /^\d/.test(before)) return -1;
    }
    const open = m[2]!;
    const close = PERCENT_CLOSE[open] ?? open;
    const interpolates = kind === "" || /[QWIrx]/.test(kind);
    let depth = 1;
    for (let k = at + m[0].length; k < len; k++) {
      const ch = source[k]!;
      if (ch === "\\") k++;
      else if (interpolates && ch === "#" && source[k + 1] === "{") {
        const end = interpolationEnd(k + 2);
        if (end > 0) k = end - 1;
      } else if (ch === close) {
        if (--depth === 0) return k + 1;
      } else if (ch === open) depth++;
    }
    unclosedPercent++;
    return -1;
  };

  /** Whether `<<` at `at` can open a Ruby heredoc rather than acting as shift/append. */
  const isHeredocPosition = (at: number): boolean => {
    if (at > 0) {
      const imm = source.charCodeAt(at - 1);
      if (
        isIdentCode(imm) ||
        imm === 41 || // ')'
        imm === 93 || // ']'
        imm === 125 || // '}'
        imm === 34 || // '"'
        imm === 39 || // "'"
        imm === 96 || // '`'
        imm === 46 // '.'
      ) {
        return false;
      }
    }
    const prevCode = prevMaskScanner(at);
    let c = prevCode();
    while (c === 32 || c === 9) c = prevCode();
    if (c < 0 || c === 10 || c === 13) return true;
    const ch = String.fromCharCode(c);
    if (REGEX_PREV.has(ch)) return true;
    if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95) {
      let word = ch;
      let prev = prevCode();
      while ((prev >= 97 && prev <= 122) || (prev >= 65 && prev <= 90) || (prev >= 48 && prev <= 57) || prev === 95) {
        word = String.fromCharCode(prev) + word;
        prev = prevCode();
      }
      const first = word.charCodeAt(0);
      if (first >= 48 && first <= 57) return false;
      if (word === "class" && prev !== 46 && prev !== 58 && prev !== 64 && prev !== 36) return false;
      return true;
    }
    return false;
  };

  /** Mask all queued Ruby heredoc bodies starting at `start` (immediately after `\n`). */
  const consumePendingHeredocs = (start: number): number => {
    const queued = pendingHeredocs.splice(0);
    let pos = start;
    for (let q = 0; q < queued.length; q++) {
      if (pos >= len) break;
      const h = queued[q]!;
      const bodyStart = pos;
      let lineStart = pos;
      let found = false;
      while (lineStart < len) {
        let m = lineStart;
        if (h.allowIndent) {
          while (m < len && (source.charCodeAt(m) === 32 || source.charCodeAt(m) === 9)) m++;
        }
        if (source.startsWith(h.label, m)) {
          const after = m + h.label.length;
          const isLineEnd =
            after === len ||
            source.charCodeAt(after) === 10 ||
            (source.charCodeAt(after) === 13 && (after + 1 === len || source.charCodeAt(after + 1) === 10));
          if (isLineEnd) {
            let closeEnd = after;
            if (closeEnd < len && source.charCodeAt(closeEnd) === 13) closeEnd++;
            if (closeEnd < len && source.charCodeAt(closeEnd) === 10) closeEnd++;
            blank(bodyStart, closeEnd);
            pos = closeEnd;
            found = true;
            break;
          }
        }
        const nl = source.indexOf("\n", lineStart);
        if (nl < 0) break;
        lineStart = nl + 1;
      }
      if (!found) {
        blank(bodyStart, len);
        pos = len;
        break;
      }
    }
    return pos;
  };

  const interpolationEnds = new Map<number, number>();
  let interpolationDepth = 0;
  let unclosedInterpolations = 0;

  /**
   * `at` is just inside the brace that opens embedded code in a literal: the offset after the brace
   * that closes it, skipping over literals in between, or -1 when it does not close.
   */
  const interpolationEnd = (at: number): number => {
    const known = interpolationEnds.get(at);
    if (known !== undefined) return known;
    if (interpolationDepth >= MAX_INTERPOLATION_DEPTH || unclosedInterpolations >= MAX_UNCLOSED_INTERPOLATIONS) return -1;
    interpolationDepth++;
    let result = -1;
    let braces = 1;
    const limit = Math.min(len, at + MAX_INTERPOLATION);
    let k = at;
    while (k < limit) {
      const ch = source.charCodeAt(k);
      if (ch === 34 || ch === 39 || ch === 96) {
        const str = readString(k, ch, true);
        // A quote that opens no closed literal (a format spec such as `{x:'>8}`) is plain text.
        if (str && str.end > str.contentEnd && str.end > k) {
          k = str.end;
          continue;
        }
      } else if (ch === 123) braces++;
      else if (ch === 125 && --braces === 0) {
        result = k + 1;
        break;
      }
      k++;
    }
    interpolationDepth--;
    if (result < 0) unclosedInterpolations++;
    interpolationEnds.set(at, result);
    return result;
  };

  /** Try to read a string, heredoc, or regex literal at `i`. Returns the `LexString`, or null. */
  const readString = (i: number, code: number, embedded = false): (LexString & { isRegex?: true; isOpaque?: true }) | null => {
    // In embedded code the caller stops at quotes only, so a prefix (`f"..."`) has already gone by.
    const prevIsIdent = !embedded && i > 0 && isIdentCode(source.charCodeAt(i - 1));
    if (prevIsIdent) {
      // A quote right after an identifier character starts a string only for prefixed literals,
      // which are tried from the prefix itself; `it's` in code is not a string start.
      if (code === 34 || code === 39 || code === 96) return null;
    }
    for (let r = 0; r < stringRules.length; r++) {
      const rule = stringRules[r]!;
      let hasR = false;
      for (let p = 0; p <= 3; p++) {
        if (p > 0) {
          if (!rule.hasPrefixes || prevIsIdent) break;
          if (i + p > len) break;
          if (!rule.prefixHasNonAscii) {
            const pc = source.charCodeAt(i + p - 1);
            if (pc >= 128 || rule.prefixAscii![pc] === 0) break;
            if (pc === 114) hasR = true;
          } else {
            const pre = source.slice(i, i + p);
            if (pre.length < p || [...pre].some((c) => !rule.rule.prefixes!.includes(c))) break;
            hasR = pre.includes("r");
          }
        }
        const at = i + p;
        if (rule.heredoc === "php") {
          if (p > 0) break;
          if (at >= len || source.charCodeAt(at) !== 60 || !source.startsWith("<<<", at)) continue;
          let k = at + 3;
          while (k < len && (source.charCodeAt(k) === 32 || source.charCodeAt(k) === 9)) k++;
          let quote = 0;
          if (k < len && (source.charCodeAt(k) === 39 || source.charCodeAt(k) === 34)) {
            quote = source.charCodeAt(k);
            k++;
          }
          const labelStart = k;
          if (k >= len || !PHP_LABEL_START.test(source[k]!)) continue;
          k++;
          while (k < len && PHP_LABEL_CHAR.test(source[k]!)) k++;
          const label = source.slice(labelStart, k);
          if (quote !== 0) {
            if (k >= len || source.charCodeAt(k) !== quote) continue;
            k++;
          }
          const openEnd = k;
          if (k < len && source.charCodeAt(k) === 13) k++;
          if (k >= len || source.charCodeAt(k) !== 10) continue;
          const contentStart = k + 1;
          let lineStart = contentStart;
          while (lineStart < len) {
            let m = lineStart;
            while (m < len && (source.charCodeAt(m) === 32 || source.charCodeAt(m) === 9)) m++;
            if (source.startsWith(label, m)) {
              const after = m + label.length;
              if (after >= len || !PHP_LABEL_CHAR.test(source[after]!)) {
                return { start: i, end: after, contentStart, contentEnd: lineStart, prefix: "", open: source.slice(at, openEnd) };
              }
            }
            const nl = source.indexOf("\n", lineStart);
            if (nl < 0) break;
            lineStart = nl + 1;
          }
          return { start: i, end: len, contentStart, contentEnd: len, prefix: "", open: source.slice(at, openEnd) };
        }
        if (rule.heredoc === "ruby") {
          if (p > 0) break;
          if (at + 2 >= len || source.charCodeAt(at) !== 60 || source.charCodeAt(at + 1) !== 60) continue;
          if (!isHeredocPosition(at)) continue;
          let k = at + 2;
          let allowIndent = false;
          const mod = source.charCodeAt(k);
          if (mod === 45 || mod === 126) {
            allowIndent = true;
            k++;
          }
          if (k >= len) continue;
          const q = source.charCodeAt(k);
          let label: string;
          if (q === 39 || q === 34 || q === 96) {
            k++;
            const labelStart = k;
            while (k < len && source.charCodeAt(k) !== q && source.charCodeAt(k) !== 10 && source.charCodeAt(k) !== 13) k++;
            if (k >= len || source.charCodeAt(k) !== q) continue;
            label = source.slice(labelStart, k);
            k++;
          } else {
            if (!((q >= 97 && q <= 122) || (q >= 65 && q <= 90) || q === 95)) continue;
            const labelStart = k;
            k++;
            while (k < len) {
              const c = source.charCodeAt(k);
              if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95) k++;
              else break;
            }
            label = source.slice(labelStart, k);
          }
          pendingHeredocs.push({ label, allowIndent });
          return { start: i, end: k, contentStart: at, contentEnd: k, prefix: "", open: source.slice(at, k), isOpaque: true };
        }
        if (rule.regex) {
          if (p > 0) break;
          if (at >= len || source.charCodeAt(at) !== 47 || !isRegexPosition(at)) continue;
          let k = at + 1;
          let inClass = false;
          while (k < len) {
            const ch = source.charCodeAt(k);
            if (ch === 92) {
              if (k + 1 < len && source.charCodeAt(k + 1) !== 10 && source.charCodeAt(k + 1) !== 13) {
                k += 2;
                continue;
              }
              k++;
              continue;
            }
            if (ch === 10) {
              return { start: i, end: k, contentStart: at + 1, contentEnd: k, prefix: "", open: "/", isRegex: true };
            }
            if (inClass) {
              if (ch === 93) inClass = false;
              k++;
              continue;
            }
            if (ch === 91) {
              inClass = true;
              k++;
              continue;
            }
            if (ch === 47) {
              let end = k + 1;
              while (end < len && /[imxoensu]/.test(source[end]!)) end++;
              return { start: i, end, contentStart: at + 1, contentEnd: k, prefix: "", open: "/", isRegex: true };
            }
            k++;
          }
          return { start: i, end: len, contentStart: at + 1, contentEnd: len, prefix: "", open: "/", isRegex: true };
        }
        if (rule.percent) {
          if (p > 0) break;
          if (embedded || source.charCodeAt(at) !== 37) continue;
          const end = percentLiteralEnd(at);
          if (end < 0) continue;
          return { start: i, end, contentStart: at, contentEnd: end, prefix: "", open: "%", isOpaque: true };
        }
        if (rule.longBracket) {
          if (p > 0) break;
          const level = longBracket(at);
          if (level < 0) continue;
          const close = `]${"=".repeat(level)}]`;
          const contentStart = at + level + 2;
          const c = source.indexOf(close, contentStart);
          const contentEnd = c < 0 ? len : c;
          return { start: i, end: c < 0 ? len : c + close.length, contentStart, contentEnd, prefix: "", open: source.slice(at, contentStart) };
        }
        if (rule.rawHashes) {
          if (!hasR) continue;
          let k = at;
          while (k < len && source.charCodeAt(k) === 35) k++;
          if (k >= len || source.charCodeAt(k) !== 34) continue;
          const close = `"${"#".repeat(k - at)}`;
          const contentStart = k + 1;
          const c = source.indexOf(close, contentStart);
          const contentEnd = c < 0 ? len : c;
          return { start: i, end: c < 0 ? len : c + close.length, contentStart, contentEnd, prefix: source.slice(i, at), open: source.slice(at, contentStart) };
        }
        if (rule.open.length === 1) {
          if (at >= len || source.charCodeAt(at) !== rule.openCode) continue;
        } else if (rule.open.length > 0) {
          if (at >= len || source.charCodeAt(at) !== rule.openCode || !source.startsWith(rule.open, at)) continue;
        }
        const prefix = p === 0 ? "" : source.slice(i, at);
        const close = rule.close;
        const closeLen = close.length;
        const closeCode = rule.closeCode;
        const contentStart = at + rule.open.length;
        if (rule.char) {
          ESCAPE.lastIndex = contentStart;
          const esc = contentStart < len && source.charCodeAt(contentStart) === 92 ? ESCAPE.exec(source) : null;
          let after: number;
          if (esc) after = contentStart + esc[0].length;
          else {
            const cp = source.codePointAt(contentStart);
            if (cp === undefined || cp === 39 || cp === 10) continue;
            after = contentStart + (cp > 0xffff ? 2 : 1);
          }
          if (closeLen === 1 ? after >= len || source.charCodeAt(after) !== closeCode : !source.startsWith(close, after)) continue;
          return { start: i, end: after + closeLen, contentStart, contentEnd: after, prefix, open: rule.open };
        }
        const interpolation = rule.interpolation !== null && (rule.interpolationPrefix === null || rule.interpolationPrefix.test(prefix)) ? rule.interpolation : null;
        const interpolationCode = interpolation === null ? -1 : interpolation.charCodeAt(0);
        /** Inside embedded code: where it starts, and how many braces are open. */
        let embeddedAt = -1;
        let braces = 0;
        let k = contentStart;
        while (k < len) {
          const ch = source.charCodeAt(k);
          if (interpolation !== null) {
            if (braces > 0) {
              if (ch === 123) braces++;
              else if (ch === 125 && --braces === 0 && interpolation !== "{") {
                // The brace may be text in a literal (`#{s.tr('}', h["k"])}`). A later end counts only on
                // the same line, so a lone quote in a regex (`#{s =~ /'/}`) doesn't run into other code.
                const end = interpolationEnd(embeddedAt);
                if (end > k + 1 && !source.slice(k, end).includes("\n")) {
                  k = end;
                  continue;
                }
              }
            } else if (ch === interpolationCode && source.startsWith(interpolation, k)) {
              // `{{` is a literal brace where a lone `{` opens embedded code.
              if (interpolation === "{" && source.charCodeAt(k + 1) === 123) {
                k += 2;
                continue;
              }
              embeddedAt = k + interpolation.indexOf("{") + 1;
              braces = 1;
              k = embeddedAt;
              continue;
            }
          }
          if (rule.escapes && ch === 92) {
            k += k + 2 < len && source.charCodeAt(k + 1) === 13 && source.charCodeAt(k + 2) === 10 ? 3 : 2;
            continue;
          }
          if (closeLen === 1 ? ch === closeCode : closeLen === 0 || (ch === closeCode && source.startsWith(close, k))) {
            if (rule.doubled && (closeLen === 1 ? k + 1 < len && source.charCodeAt(k + 1) === closeCode : source.startsWith(close, k + closeLen))) {
              k += closeLen * 2;
              continue;
            }
            // The quote is inside embedded code: it opens a literal there instead of closing this one.
            const resume = braces > 0 ? interpolationEnd(embeddedAt) : -1;
            if (resume > k) {
              braces = 0;
              k = resume;
              continue;
            }
            return { start: i, end: k + closeLen, contentStart, contentEnd: k, prefix, open: rule.open };
          }
          if (ch === 10 && !rule.multiline) return { start: i, end: k, contentStart, contentEnd: k, prefix, open: rule.open };
          k++;
        }
        return { start: i, end: len, contentStart, contentEnd: len, prefix, open: rule.open };
      }
    }
    return null;
  };

  let i = 0;
  let plainStart = 0;
  outer: while (i < len) {
    const code = source.charCodeAt(i);
    let checkBlock: boolean;
    let checkLine: boolean;
    let checkString: boolean;
    if (code < 128) {
      const bits = triggers[code]!;
      if ((bits & (TRIG_BLOCK | TRIG_LINE | TRIG_STR_OPEN | TRIG_STR_PREFIX | TRIG_NEWLINE)) === 0) {
        i++;
        continue;
      }
      if ((bits & TRIG_NEWLINE) !== 0 && pendingHeredocs.length > 0) {
        mask.push(source.slice(plainStart, i + 1));
        i = consumePendingHeredocs(i + 1);
        plainStart = i;
        continue;
      }
      checkBlock = (bits & TRIG_BLOCK) !== 0;
      checkLine = (bits & TRIG_LINE) !== 0;
      if ((bits & TRIG_STR_OPEN) !== 0) {
        checkString = true;
      } else if ((bits & TRIG_STR_PREFIX) !== 0) {
        if (i > 0 && isIdentCode(source.charCodeAt(i - 1))) {
          checkString = false;
        } else if (!nonAsciiString) {
          const next = i + 1 < len ? source.charCodeAt(i + 1) : -1;
          checkString = next >= 0 && next < 128 && (triggers[next]! & TRIG_AFTER_PREFIX) !== 0;
        } else {
          checkString = true;
        }
      } else {
        checkString = false;
      }
      if (!checkBlock && !checkLine && !checkString) {
        i++;
        continue;
      }
    } else {
      if (!hasNonAsciiTrigger) {
        i++;
        continue;
      }
      checkBlock = nonAsciiBlock;
      checkLine = nonAsciiLine;
      checkString = nonAsciiString;
    }

    // Block comments.
    if (checkBlock) {
      for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
        const b = blocks[bIdx]!;
        if (b.lineStart && !atLineStart(i)) continue;
        if (b.open.length > 0 && (code !== b.openCode || (b.open.length > 1 && !source.startsWith(b.open, i)))) continue;
        if (i > plainStart) mask.push(source.slice(plainStart, i));
        let bodyEnd = len;
        let end = len;
        if (!b.lineStart && !b.nested) {
          const c = source.indexOf(b.close, i + b.open.length);
          if (c >= 0) {
            bodyEnd = c;
            end = c + b.close.length;
          }
        } else {
          let depth = 1;
          let k = i + b.open.length;
          while (k < len) {
            if (b.lineStart) {
              if (atLineStart(k) && source.startsWith(b.close, k)) {
                bodyEnd = k;
                end = lineEnd(k);
                break;
              }
              k++;
              continue;
            }
            const kc = source.charCodeAt(k);
            if (b.nested && kc === b.openCode && source.startsWith(b.open, k)) {
              depth++;
              k += b.open.length;
              continue;
            }
            if (kc === b.closeCode && source.startsWith(b.close, k)) {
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
        }
        pushComment(i, i + b.open.length, bodyEnd, end);
        i = end;
        plainStart = i;
        continue outer;
      }
    }

    // Line comments.
    if (checkLine) {
      for (let lIdx = 0; lIdx < lines.length; lIdx++) {
        const line = lines[lIdx]!;
        if (line.open.length > 0 && (code !== line.openCode || (line.open.length > 1 && !source.startsWith(line.open, i)))) continue;
        if (line.notBefore) {
          let skip = false;
          for (let j = 0; j < line.notBefore.length; j++) {
            if (source.startsWith(line.notBefore[j]!, i + line.open.length)) {
              skip = true;
              break;
            }
          }
          if (skip) continue;
        }
        if (line.isHash && i > 0 && source.charCodeAt(i - 1) === 36) continue;
        if (i > plainStart) mask.push(source.slice(plainStart, i));
        if (hasLongBracket) {
          const level = longBracket(i + line.open.length);
          if (level >= 0) {
            const close = `]${"=".repeat(level)}]`;
            const bodyStart = i + line.open.length + level + 2;
            const c = source.indexOf(close, bodyStart);
            const end = c < 0 ? len : c + close.length;
            pushComment(i, bodyStart, c < 0 ? len : c, end);
            i = end;
            plainStart = i;
            continue outer;
          }
        }
        const end = lineEnd(i);
        pushComment(i, i + line.open.length, end, end);
        i = end;
        plainStart = i;
        continue outer;
      }
    }
    // Strings and regex literals.
    if (checkString) {
      const str = readString(i, code);
      if (str) {
        if (i > plainStart) mask.push(source.slice(plainStart, i));
        if (str.isRegex) {
          blank(i, str.end);
        } else if (str.isOpaque) {
          mask.push('"');
          blank(i + 1, str.end - 1);
          if (str.end - i > 1) mask.push('"');
        } else {
          strings.push(str);
          mask.push('"');
          blank(i + 1, str.end - 1);
          if (str.end - i > 1) mask.push('"');
        }
        i = str.end;
        plainStart = i;
        continue;
      }
    }

    i++;
  }

  let maskStr: string;
  if (mask.length === 0) {
    maskStr = plainStart === 0 ? source : source.slice(plainStart);
  } else {
    if (plainStart < len) mask.push(source.slice(plainStart));
    maskStr = mask.join("");
  }

  const byStart = new Map<number, LexString>();
  for (let j = 0; j < strings.length; j++) {
    const s = strings[j]!;
    byStart.set(s.start, s);
  }
  return { source, mask: maskStr, comments, strings, position, stringAt: (offset) => byStart.get(offset) };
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
