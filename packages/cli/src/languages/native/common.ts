/**
 * The contract between the language-independent scanner (`../foreign.ts`) and one language's
 * detector, plus helpers every detector uses.
 *
 * A detector applies the same rule as the JavaScript scanner: **a place gets a code only if it
 * provably creates a new error object each time it runs** (`new X(...)` in Java, C# and PHP;
 * a call to a known exception class in Python, Kotlin and Ruby; `errors.New` / `fmt.Errorf` in
 * Go). Anything that looks like it raises an error but cannot be proven fresh is ambiguous:
 * reported, never rewritten.
 */
import type { SkipKind } from "../../throws.js";
import { literalValue, type Lexed, type LiteralSyntax } from "../lexer.js";
import { closeAngle, closeOf, readName, skipSpaces, splitTop, trim } from "../text.js";
import type { SymbolFinder } from "../symbols.js";

export type Classified =
  | {
      type: "site";
      start: number;
      end: number;
      kind: string;
      message: string | null;
      messagePattern: string | null;
      /** When the code is not wrapped as written (Python `raise ValueError` -> `ValueError()`). */
      wrapText?: string;
    }
  | { type: "ambiguous"; start: number; end: number; reason: string }
  | { type: "skip"; skipKind: SkipKind; reason: string };

/** A statement that raises an error, and the value(s) it raises. */
export interface Raise {
  /** Where the statement starts (the `throw`/`raise` keyword, or the `return`). */
  start: number;
  /** The raised values: one, or several for a Go `return a, b`. */
  values: [number, number][];
  /** Set when nothing is raised (`raise` alone, `throw;`): the statement re-raises. */
  bare?: boolean;
}

export interface IdentifyCall {
  /** The whole call. */
  start: number;
  end: number;
  /** The wrapped expression. */
  innerStart: number;
  innerEnd: number;
  /** The code argument, when it is a plain string literal; its offsets include the quotes. */
  code: string | null;
  codeStart: number | null;
  codeEnd: number | null;
}

export interface Instrument {
  /** The call that wraps `expr` with `code`. */
  wrap(expr: string, code: string): string;
  /** Where and what to insert so the wrap compiles (an import), or null when nothing is needed. */
  importEdit: { at: number; text: string } | null;
}

export interface FileDetection {
  raises: Raise[];
  identifyCalls: IdentifyCall[];
  classify(start: number, end: number): Classified;
  /**
   * For a raised value that is a variable: the range of the expression that created the error, when
   * the variable can only hold that one new error (it is bound exactly once in the same function).
   */
  follow?(start: number, end: number): [number, number] | null;
  instrument: Instrument;
  symbol: SymbolFinder;
}

export interface DetectInput {
  file: string;
  lx: Lexed;
  /**
   * Whether a class name (as written, possibly qualified) is known to be an exception class. Pass
   * `builtins: false` when the file imports the name from somewhere: then it is not the built-in.
   */
  isErrorClass(name: string, options?: { builtins?: boolean }): boolean;
  /** Lazily computed set of every identifier written in code (`lx.mask`). */
  identifiers(): ReadonlySet<string>;
}

export interface ClassDeclaration {
  name: string;
  bases: string[];
}

export interface NativeDetector {
  /** Exception classes built into the language and its standard library. */
  builtins: ReadonlySet<string>;
  /** Classes declared in a file, with what they extend, so project exception classes are known. */
  declarations?(lx: Lexed): ClassDeclaration[];
  detect(input: DetectInput): FileDetection;
}

// ---------------------------------------------------------------- helpers

const MAX_PATTERN = 200;

/** A string literal that is exactly [s, e). */
export function literalAt(lx: Lexed, s: number, e: number) {
  const str = lx.stringAt(s);
  return str && str.end === e ? str : undefined;
}

/**
 * The message of an error from its first argument: the text when it is a plain literal, else
 * (for an interpolated literal) its fixed text with `${…}` for each substitution.
 */
export function messageOf(
  lx: Lexed,
  arg: [number, number] | undefined,
  syntax: LiteralSyntax,
  pattern: (raw: string) => string | null,
): { message: string | null; messagePattern: string | null } {
  if (!arg) return { message: null, messagePattern: null };
  const str = literalAt(lx, arg[0], arg[1]);
  if (!str) return { message: null, messagePattern: null };
  const value = literalValue(str, lx.source, syntax);
  if (value !== null) return { message: value, messagePattern: null };
  const p = pattern(lx.source.slice(str.contentStart, str.contentEnd));
  if (p === null || p.replaceAll("${…}", "").trim() === "") return { message: null, messagePattern: null };
  return { message: null, messagePattern: p.length > MAX_PATTERN ? `${p.slice(0, MAX_PATTERN - 3)}...` : p };
}

/** `Name(args)` exactly covering [s, e): the name and the argument ranges. */
export function callShape(mask: string, s: number, e: number, seps: string[]): { name: string; nameEnd: number; open: number; close: number; args: [number, number][] } | null {
  const n = readName(mask, s, seps);
  if (!n) return null;
  const open = skipSpaces(mask, n.end);
  if (mask[open] !== "(") return null;
  const close = closeOf(mask, open);
  if (close < 0 || trim(mask, close, e)[0] !== e) return null;
  return { name: n.name, nameEnd: n.end, open, close, args: splitTop(mask, open + 1, close - 1) };
}

/** Find `<callee>(` calls: every place where one of `callees` is called, with its two arguments. */
export function findIdentifyCalls(lx: Lexed, callees: string[]): IdentifyCall[] {
  if (callees.length === 0) return [];
  const mask = lx.mask;
  const escaped = callees.map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).sort((a, b) => b.length - a.length);
  const re = new RegExp(`(?<![\\w.$\\\\:])(?:${escaped.join("|")})\\s*\\(`, "g");
  const out: IdentifyCall[] = [];
  for (const m of mask.matchAll(re)) {
    const open = m.index! + m[0].length - 1;
    const close = closeOf(mask, open);
    if (close < 0) continue;
    const args = splitTop(mask, open + 1, close - 1);
    if (args.length !== 2) continue;
    const [inner, codeArg] = args as [[number, number], [number, number]];
    const str = literalAt(lx, codeArg[0], codeArg[1]);
    const code = str ? lx.source.slice(str.contentStart, str.contentEnd) : null;
    out.push({
      start: m.index!,
      end: close,
      innerStart: inner[0],
      innerEnd: inner[1],
      code,
      codeStart: str ? str.start : null,
      codeEnd: str ? str.end : null,
    });
  }
  return out;
}

export const skip = (skipKind: SkipKind, reason: string): Classified => ({ type: "skip", skipKind, reason });

export const RETHROW = "rethrows an existing error (a caught error, a parameter, or a shared value)";
export const OTHER = "the raised value is not a new error created here";

/** Replace `{…}`-style interpolations: `open` starts one, braces balance inside. */
export function replaceInterpolations(raw: string, open: string, doubledEscape: boolean): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    if (doubledEscape && raw.startsWith(open + open.slice(-1), i) && open.length === 1) {
      out += open;
      i += 1;
      continue;
    }
    if (raw.startsWith(open, i)) {
      let depth = 0;
      // Count braces from the opening one: `${`, `#{` and `{` end with it, PHP's `{$` starts with it.
      let k = i + open.lastIndexOf("{");
      for (; k < raw.length; k++) {
        if (raw[k] === "{") depth++;
        else if (raw[k] === "}" && --depth === 0) break;
      }
      out += "${…}";
      i = k;
      continue;
    }
    out += raw[i];
  }
  return out;
}

/** Line ending used by a file. */
export function eolOf(text: string): string {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

const KOTLIN_FILE_ANNOTATION = /@file\s*:/y;

/** End offset of the last leading Kotlin `@file:` annotation starting at `start`, or -1 if none. */
function skipKotlinFileAnnotations(mask: string, start: number): number {
  let p = skipSpaces(mask, start, true);
  let lastEnd = -1;
  while (p < mask.length) {
    KOTLIN_FILE_ANNOTATION.lastIndex = p;
    const m = KOTLIN_FILE_ANNOTATION.exec(mask);
    if (!m) break;
    p = skipSpaces(mask, m.index + m[0].length, true);
    if (mask[p] === "[") {
      const close = closeOf(mask, p);
      if (close < 0) break;
      p = close;
    } else {
      const name = readName(mask, p, ["."]);
      if (!name) break;
      p = name.end;
      let next = skipSpaces(mask, p);
      if (mask[next] === "<") {
        const afterAngle = closeAngle(mask, next);
        if (afterAngle > 0) {
          p = afterAngle;
          next = skipSpaces(mask, p);
        }
      }
      if (mask[next] === "(") {
        const close = closeOf(mask, next);
        if (close < 0) break;
        p = close;
      }
    }
    lastEnd = p;
    p = skipSpaces(mask, p, true);
  }
  return lastEnd;
}

/** After the last line matching `re` (at column 0), else after the line matching `fallback`, else at the top. */
export function insertAfter(
  lx: Lexed,
  re: RegExp,
  fallback: RegExp | null,
  line: string,
  options?: { skipKotlinFileAnnotations?: boolean },
): { at: number; text: string } {
  const { mask, source } = lx;
  const eol = eolOf(source);
  let at = -1;
  for (const m of mask.matchAll(re)) at = m.index! + m[0].length;
  if (at >= 0) {
    const nl = source.indexOf("\n", at);
    return nl < 0 ? { at: source.length, text: `${eol}${line}${eol}` } : { at: nl + 1, text: `${line}${eol}` };
  }
  const f = fallback ? fallback.exec(mask) : null;
  if (f) {
    const nl = source.indexOf("\n", f.index + f[0].length);
    return nl < 0 ? { at: source.length, text: `${eol}${eol}${line}${eol}` } : { at: nl + 1, text: `${eol}${line}${eol}` };
  }
  // At the top, after leading comments and blank lines.
  let k = 0;
  while (k < source.length) {
    const nl = source.indexOf("\n", k);
    if (mask.slice(k, nl < 0 ? mask.length : nl).trim() !== "") break;
    k = nl < 0 ? source.length : nl + 1;
  }
  if (options?.skipKotlinFileAnnotations) {
    const annEnd = skipKotlinFileAnnotations(mask, k);
    if (annEnd >= 0) {
      const nl = source.indexOf("\n", annEnd);
      return nl < 0 ? { at: source.length, text: `${eol}${eol}${line}${eol}` } : { at: nl + 1, text: `${eol}${line}${eol}` };
    }
  }
  return { at: k, text: `${line}${eol}${eol}` };
}
