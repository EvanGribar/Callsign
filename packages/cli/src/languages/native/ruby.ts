/**
 * Ruby: every form of `raise` that creates a new exception becomes
 * `raise Callsign.identify(<exception>, "APP-8F29C2A1")`, with `require "callsign"` added once:
 *
 *   raise NotFound.new("gone")   ->  raise Callsign.identify(NotFound.new("gone"), "...")
 *   raise NotFound, "gone"       ->  raise Callsign.identify(NotFound.new("gone"), "...")
 *   raise NotFound               ->  raise Callsign.identify(NotFound.new, "...")
 *   raise "gone"                 ->  raise Callsign.identify(RuntimeError.new("gone"), "...")
 *
 * Each rewrite raises exactly what Ruby raised before (`raise C, m` calls `C.exception(m)`, which
 * is `C.new(m)` for a class). `Foo.new(...)` is always fresh; the shorter forms are rewritten only
 * when `Foo` is a known exception class, because a constant can also hold an existing exception.
 */
import type { Lexed } from "../lexer.js";
import { indentSymbols } from "../symbols.js";
import {
  closeOf,
  lastSegment,
  lineStartOf,
  readName,
  skipSpaces,
  splitTop,
  standsAlone,
  trim,
  valueEnd,
} from "../text.js";
import {
  eolOf,
  findIdentifyCalls,
  literalAt,
  messageOf,
  OTHER,
  replaceInterpolations,
  RETHROW,
  skip,
  type Classified,
  type ClassDeclaration,
  type DetectInput,
  type FileDetection,
  type NativeDetector,
  type Raise,
} from "./common.js";

const BUILTINS = new Set([
  "Exception",
  "StandardError",
  "RuntimeError",
  "ArgumentError",
  "TypeError",
  "NameError",
  "NoMethodError",
  "IOError",
  "EOFError",
  "KeyError",
  "IndexError",
  "StopIteration",
  "RangeError",
  "FloatDomainError",
  "NotImplementedError",
  "ZeroDivisionError",
  "FrozenError",
  "SecurityError",
  "SystemCallError",
  "EncodingError",
  "FiberError",
  "ThreadError",
  "RegexpError",
  "LocalJumpError",
  "ScriptError",
  "LoadError",
  "SyntaxError",
  "SignalException",
  "Interrupt",
  "SystemExit",
  "NoMatchingPatternError",
  "NoMatchingPatternKeyError",
  "ClosedQueueError",
  "UncaughtThrowError",
  "Timeout::Error",
  "JSON::ParserError",
]);

const SEPS = ["::"];
const SYNTAX = { interpolation: /#\{/, interpolatingOpen: ['"'], singleQuoteRaw: ["'"] };
const pattern = (raw: string) => replaceInterpolations(raw, "#{", false);

function declarations(lx: Lexed): ClassDeclaration[] {
  const out: ClassDeclaration[] = [];
  for (const m of lx.mask.matchAll(/^[ \t]*class[ \t]+([\w:]+)[ \t]*(?:<[ \t]*(::)?([\w:]+))?/gm)) {
    out.push({ name: lastSegment(m[1]!), bases: m[3] ? [lastSegment(m[3])] : [] });
  }
  for (const m of lx.mask.matchAll(/\b([A-Z]\w*)[ \t]*=[ \t]*Class\.new\([ \t]*(?:::)?([\w:]+)/g)) {
    out.push({ name: m[1]!, bases: [lastSegment(m[2]!)] });
  }
  return out;
}

/** A constant (`Foo`, `A::Foo`, `::Foo`) exactly covering [s, e). */
function constantAt(mask: string, s: number, e: number): string | null {
  const n = readName(mask, s, SEPS);
  return n && n.end === e && /^[A-Z]/.test(lastSegment(n.name)) ? n.name : null;
}

function detect({ lx, isErrorClass }: DetectInput): FileDetection {
  const { mask, source } = lx;
  const identifyCalls = findIdentifyCalls(lx, ["Callsign.identify", "::Callsign.identify"]);

  const classify = (s: number, e: number): Classified => {
    const args = splitTop(mask, s, e).filter(([a, b]) => !/^cause\s*:/.test(mask.slice(a, b)));
    if (args.length === 0) return skip("rethrow", RETHROW);
    const [first, second] = args as [[number, number], [number, number] | undefined];
    const text = (r: [number, number]) => source.slice(r[0], r[1]);
    if (args.length > 2)
      return {
        type: "ambiguous",
        start: first[0],
        end: args[2]![1],
        reason: "raise with a backtrace argument; wrap the exception in Callsign.identify by hand",
      };
    if (args.length === 2) {
      const cls = constantAt(mask, first[0], first[1]);
      if (cls && isErrorClass(cls)) {
        return {
          type: "site",
          start: first[0],
          end: second![1],
          kind: lastSegment(cls),
          ...messageOf(lx, second, SYNTAX, pattern),
          wrapText: `${text(first)}.new(${text(second!)})`,
        };
      }
      return {
        type: "ambiguous",
        start: first[0],
        end: second![1],
        reason: cls
          ? `\`${cls}\` is not a known exception class (a built-in, a class in this project that inherits from one, or one listed in errorClasses.ruby)`
          : "the first argument of raise is not an exception class",
      };
    }
    const [a, b] = first;
    // Foo.new(...) / Foo.new
    const n = readName(mask, a, SEPS);
    if (
      n &&
      /^[A-Z]/.test(lastSegment(n.name)) &&
      mask.startsWith(".new", n.end) &&
      !/\w/.test(mask[n.end + 4] ?? "")
    ) {
      let end = n.end + 4;
      let argRange: [number, number] | undefined;
      const open = skipSpaces(mask, end);
      if (mask[open] === "(") {
        const close = closeOf(mask, open);
        if (close > 0) {
          argRange = splitTop(mask, open + 1, close - 1)[0];
          end = close;
        }
      }
      if (trim(mask, end, b)[0] === b)
        return {
          type: "site",
          start: a,
          end: b,
          kind: lastSegment(n.name),
          ...messageOf(lx, argRange, SYNTAX, pattern),
        };
    }
    const cls = constantAt(mask, a, b);
    if (cls) {
      if (isErrorClass(cls))
        return {
          type: "site",
          start: a,
          end: b,
          kind: lastSegment(cls),
          message: null,
          messagePattern: null,
          wrapText: `${text(first)}.new`,
        };
      return {
        type: "ambiguous",
        start: a,
        end: b,
        reason: `\`${cls}\` is not a known exception class (a built-in, a class in this project that inherits from one, or one listed in errorClasses.ruby)`,
      };
    }
    const str = literalAt(lx, a, b);
    if (str && (str.open === '"' || str.open === "'")) {
      return {
        type: "site",
        start: a,
        end: b,
        kind: "RuntimeError",
        ...messageOf(lx, first, SYNTAX, pattern),
        wrapText: `RuntimeError.new(${text(first)})`,
      };
    }
    if (/^[@$]?[a-z_]\w*$/.test(mask.slice(a, b))) return skip("rethrow", RETHROW);
    if (/^[a-z_][\w.]*[?!]?\s*(\(|$)/.test(mask.slice(a, b)))
      return { type: "ambiguous", start: a, end: b, reason: "the method may return an existing exception" };
    return skip("other", OTHER);
  };

  const raises: Raise[] = [];
  for (const m of mask.matchAll(/\b(?:raise|fail)\b/g)) {
    const at = m.index!;
    const len = m[0].length;
    if (!standsAlone(mask, at, len, /[\w.$@:]/)) continue;
    const next = mask[at + len];
    if (next === "?" || next === "!" || next === ":" || (next === "=" && mask[at + len + 1] !== "=")) continue;
    if (/\bdef\s*$/.test(mask.slice(lineStartOf(mask, at), at))) continue;
    let vs: number;
    let ve: number;
    if (mask[at + len] === "(") {
      const close = closeOf(mask, at + len);
      if (close < 0) continue;
      [vs, ve] = trim(mask, at + len + 1, close - 1);
    } else {
      const s = skipSpaces(mask, at + len);
      [vs, ve] = trim(
        mask,
        s,
        valueEnd(mask, s, {
          newline: true,
          stopWords: ["if", "unless", "while", "until", "rescue", "and", "or", "then", "do", "end"],
        }),
      );
    }
    if (ve <= vs) raises.push({ start: at, values: [], bare: true });
    else raises.push({ start: at, values: [[vs, ve]] });
  }

  const eol = eolOf(source);
  let importEdit: { at: number; text: string } | null = null;
  if (!/^[ \t]*require[ \t(]*["']callsign["']/m.test(source)) {
    let at = -1;
    for (const m of mask.matchAll(/^require(?:_relative)?\b[^\n]*/gm)) at = m.index! + m[0].length;
    if (at >= 0) {
      const nl = source.indexOf("\n", at);
      importEdit = { at: nl < 0 ? source.length : nl + 1, text: `require "callsign"${eol}` };
      if (nl < 0) importEdit.text = `${eol}require "callsign"${eol}`;
    } else {
      // After leading comments (magic comments, license) and blank lines.
      let k = 0;
      while (k < source.length) {
        const lineEnd = source.indexOf("\n", k);
        const line = mask.slice(k, lineEnd < 0 ? mask.length : lineEnd);
        if (line.trim() !== "") break;
        k = lineEnd < 0 ? source.length : lineEnd + 1;
      }
      importEdit = { at: k, text: `require "callsign"${eol}${eol}` };
    }
  }

  return {
    raises,
    identifyCalls,
    classify,
    instrument: { wrap: (expr, code) => `Callsign.identify(${expr}, "${code}")`, importEdit },
    symbol: indentSymbols(mask, /^\s*def\s+(?:self\.)?(?<name>[\w?!=]+)/, /^\s*(?:class|module)\s+(?<name>[\w:]+)/),
  };
}

export const ruby: NativeDetector = { builtins: BUILTINS, declarations, detect };
