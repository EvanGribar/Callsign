/**
 * Java, Kotlin, C# and PHP: `throw <exception>` becomes `throw <identify>(<exception>, "CODE")`.
 *
 * - Java, C#, PHP: `new X(...)` always allocates a new object, so every `throw new X(...)` is
 *   provably fresh, whatever `X` is. Rewritten as `Callsign.identify(...)` (Java),
 *   `Callsign.Identify(...)` (C#) and `\Callsign\identify(...)` (PHP, no import needed).
 * - Kotlin has no `new`: `throw X(...)` is fresh when `X` is a known exception class (built in,
 *   declared in the project with a known exception as its supertype, or configured).
 */
import type { Lexed, LiteralSyntax } from "../lexer.js";
import { braceSymbols, cFamilyFunction, type BraceRules } from "../symbols.js";
import {
  closeAngle,
  closeOf,
  lastSegment,
  readName,
  skipSpaces,
  splitTop,
  standsAlone,
  trim,
  valueEnd,
} from "../text.js";
import {
  callShape,
  eolOf,
  findIdentifyCalls,
  insertAfter,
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
  type Instrument,
  type NativeDetector,
  type Raise,
} from "./common.js";

const JVM_PACKAGE = "io.github.evangribar.callsign";
const DOTNET_NAMESPACE = "CallsignRuntime";

interface CFamily {
  /** `new X(...)` is how errors are made (true), or a constructor is a plain call (Kotlin). */
  usesNew: boolean;
  /** `new X { ... }` is valid without `()` (C# object initializers). */
  braceInitWithoutParens?: boolean;
  seps: string[];
  /** Statements end at a newline (Kotlin) as well as at `;`. */
  newlineEnds: boolean;
  syntax: LiteralSyntax;
  pattern: (raw: string) => string | null;
  symbols: BraceRules;
  builtins: ReadonlySet<string>;
  declarations?: (lx: Lexed) => ClassDeclaration[];
  /** The identify callees this file can use, and how to wrap and import. */
  runtime: (lx: Lexed, identifiers: () => ReadonlySet<string>) => { callees: string[]; instrument: Instrument };
}

function cFamily(lang: CFamily): NativeDetector {
  const detect = ({ lx, isErrorClass, identifiers }: DetectInput): FileDetection => {
    const { mask } = lx;
    const { callees, instrument } = lang.runtime(lx, identifiers);
    const identifyCalls = findIdentifyCalls(lx, callees);
    const notKnown = (name: string) =>
      `\`${name}\` is not a known exception class (a built-in, a class in this project whose supertype is one, or one listed in errorClasses.kotlin)`;

    const classify = (s: number, e: number): Classified => {
      if (lang.usesNew && mask.startsWith("new", s) && !/\w/.test(mask[s + 3] ?? "")) {
        let k = skipSpaces(mask, s + 3, true);
        if (mask.startsWith("class", k) && !/\w/.test(mask[k + 5] ?? ""))
          return { type: "site", start: s, end: e, kind: "class", message: null, messagePattern: null };
        const n = readName(mask, k, lang.seps);
        if (n) {
          k = Math.min(skipSpaces(mask, n.end, true), e);
          if (k < e && mask[k] === "<") {
            const after = closeAngle(mask, k);
            if (after > 0 && after <= e) k = Math.min(skipSpaces(mask, after, true), e);
          }
          let args: [number, number][] = [];
          if (k < e && mask[k] === "(") {
            const close = closeOf(mask, k);
            if (close < 0 || close > e) return skip("other", OTHER);
            args = splitTop(mask, k + 1, close - 1);
            k = Math.min(skipSpaces(mask, close, true), e);
          } else if (!(lang.braceInitWithoutParens && k < e && mask[k] === "{") && !lang.seps.includes("\\")) {
            return skip("other", OTHER); // `new X` without arguments is PHP only (or C# object initializer).
          }
          if (k < e && mask[k] === "{") {
            const close = closeOf(mask, k);
            if (close < 0 || close > e) return skip("other", OTHER);
            k = close;
          }
          if (trim(mask, k, e)[0] === e) {
            return {
              type: "site",
              start: s,
              end: e,
              kind: lastSegment(n.name),
              ...messageOf(lx, args[0], lang.syntax, lang.pattern),
            };
          }
          // `new X().withDetail()`: the method may return another object.
          return {
            type: "ambiguous",
            start: s,
            end: e,
            reason: "a method is called on the new exception, and it may return a different object",
          };
        }
      }
      const call = callShape(mask, s, e, lang.seps);
      if (call) {
        if (!lang.usesNew && isErrorClass(call.name)) {
          return {
            type: "site",
            start: s,
            end: e,
            kind: lastSegment(call.name),
            ...messageOf(lx, call.args[0], lang.syntax, lang.pattern),
          };
        }
        const upper = /^[A-Z]/.test(lastSegment(call.name));
        return {
          type: "ambiguous",
          start: s,
          end: e,
          reason: !lang.usesNew && upper ? notKnown(call.name) : "the method may return an existing exception",
        };
      }
      const name = readName(mask, s, lang.seps);
      if (name && name.end === e) return skip("rethrow", RETHROW);
      if (/^\$\w+$/.test(mask.slice(s, e))) return skip("rethrow", RETHROW);
      if (literalAt(lx, s, e)) return skip("primitive", "a string cannot be thrown; throw an exception instead");
      if (/\)\s*$/.test(mask.slice(s, e)))
        return { type: "ambiguous", start: s, end: e, reason: "the method may return an existing exception" };
      return skip("other", OTHER);
    };

    const raises: Raise[] = [];
    for (const m of mask.matchAll(/\bthrow\b/g)) {
      const at = m.index!;
      if (!standsAlone(mask, at, 5)) continue;
      const s = skipSpaces(mask, at + 5, !lang.newlineEnds);
      const [vs, ve] = trim(
        mask,
        s,
        valueEnd(mask, s, { newline: lang.newlineEnds, comma: true, colon: !lang.newlineEnds }),
      );
      if (ve <= vs) raises.push({ start: at, values: [], bare: true });
      else raises.push({ start: at, values: [[vs, ve]] });
    }

    return { raises, identifyCalls, classify, instrument, symbol: braceSymbols(mask, lang.symbols) };
  };
  return { builtins: lang.builtins, ...(lang.declarations ? { declarations: lang.declarations } : {}), detect };
}

// ---------------------------------------------------------------- imports

function jvmRuntime(semicolon: boolean) {
  return (lx: Lexed, identifiers: () => ReadonlySet<string>): { callees: string[]; instrument: Instrument } => {
    const fq = `${JVM_PACKAGE}.Callsign.identify`;
    const end = semicolon ? ";" : "";
    const imported = new RegExp(
      `^import\\s+${JVM_PACKAGE.replaceAll(".", "\\.")}\\.(?:Callsign|\\*)\\s*;?\\s*$`,
      "m",
    ).test(lx.mask);
    const staticImport = new RegExp(
      `^import\\s+(?:static\\s+)?${JVM_PACKAGE.replaceAll(".", "\\.")}\\.Callsign\\.identify\\s*;?\\s*$`,
      "m",
    ).test(lx.mask);
    const callees = [fq, ...(imported ? ["Callsign.identify"] : []), ...(staticImport ? ["identify"] : [])];
    const free = imported ? false : !identifiers().has("Callsign");
    const callee = imported ? "Callsign.identify" : free ? "Callsign.identify" : fq;
    const importEdit =
      imported || !free
        ? null
        : insertAfter(
            lx,
            /^import\s[^\n]*/gm,
            /^package\s[^\n]*/m,
            `import ${JVM_PACKAGE}.Callsign${end}`,
            !semicolon ? { skipKotlinFileAnnotations: true } : undefined,
          );
    return { callees, instrument: { wrap: (expr, code) => `${callee}(${expr}, "${code}")`, importEdit } };
  };
}

const CSHARP_PP_IF = /^[ \t]*#[ \t]*if\b/;
const CSHARP_PP_ENDIF = /^[ \t]*#[ \t]*endif\b/;
const CSHARP_CALLSIGN_USING = new RegExp(`^[ \\t]*(?:global\\s+)?using\\s+${DOTNET_NAMESPACE}\\s*;`);
const CSHARP_TOP_USING = /^(?:global\s+)?using\s+(?:static\s+)?[\w.]+(?:\s*=\s*[\w.<>, ]+)?\s*;/;

/** Scan top-level C# `using` directives outside `#if` / `#endif` conditional blocks. */
function scanDotnetUsings(mask: string): { hasCallsignUsing: boolean; foundTopUsing: boolean; lastUsingNl: number } {
  let depth = 0;
  let hasCallsignUsing = false;
  let foundTopUsing = false;
  let lastUsingNl = -1;
  let pos = 0;
  while (pos < mask.length) {
    const nl = mask.indexOf("\n", pos);
    const lineEnd = nl < 0 ? mask.length : nl;
    const line = mask.slice(pos, lineEnd);
    if (CSHARP_PP_IF.test(line)) {
      depth++;
    } else if (CSHARP_PP_ENDIF.test(line)) {
      if (depth > 0) depth--;
    } else if (depth === 0) {
      if (CSHARP_CALLSIGN_USING.test(line)) hasCallsignUsing = true;
      if (CSHARP_TOP_USING.test(line)) {
        foundTopUsing = true;
        lastUsingNl = nl;
      }
    }
    if (nl < 0) break;
    pos = nl + 1;
  }
  return { hasCallsignUsing, foundTopUsing, lastUsingNl };
}

function dotnetImportEdit(
  lx: Lexed,
  foundTopUsing: boolean,
  lastUsingNl: number,
  line: string,
): { at: number; text: string } {
  const { mask, source } = lx;
  const eol = eolOf(source);
  if (foundTopUsing) {
    return lastUsingNl < 0
      ? { at: source.length, text: `${eol}${line}${eol}` }
      : { at: lastUsingNl + 1, text: `${line}${eol}` };
  }
  // Fall back to the top of the file, after leading comments and blank lines.
  let k = 0;
  while (k < source.length) {
    const nl = source.indexOf("\n", k);
    if (mask.slice(k, nl < 0 ? mask.length : nl).trim() !== "") break;
    k = nl < 0 ? source.length : nl + 1;
  }
  return { at: k, text: `${line}${eol}${eol}` };
}

function dotnetRuntime(
  lx: Lexed,
  identifiers: () => ReadonlySet<string>,
): { callees: string[]; instrument: Instrument } {
  const fq = `global::${DOTNET_NAMESPACE}.Callsign.Identify`;
  const { hasCallsignUsing: using, foundTopUsing, lastUsingNl } = scanDotnetUsings(lx.mask);
  const callees = [fq, `${DOTNET_NAMESPACE}.Callsign.Identify`, ...(using ? ["Callsign.Identify"] : [])];
  const free = using ? false : !identifiers().has("Callsign");
  const callee = using || free ? "Callsign.Identify" : fq;
  const importEdit =
    using || !free ? null : dotnetImportEdit(lx, foundTopUsing, lastUsingNl, `using ${DOTNET_NAMESPACE};`);
  return { callees, instrument: { wrap: (expr, code) => `${callee}(${expr}, "${code}")`, importEdit } };
}

function phpRuntime(lx: Lexed): { callees: string[]; instrument: Instrument } {
  const usesFunction = /^\s*use\s+function\s+\\?Callsign\\identify\s*;/m.test(lx.mask);
  return {
    callees: ["\\Callsign\\identify", ...(usesFunction ? ["identify"] : [])],
    instrument: { wrap: (expr, code) => `\\Callsign\\identify(${expr}, '${code}')`, importEdit: null },
  };
}

// ---------------------------------------------------------------- Kotlin classes

const KOTLIN_BUILTINS = new Set([
  "Throwable",
  "Exception",
  "Error",
  "RuntimeException",
  "IllegalStateException",
  "IllegalArgumentException",
  "UnsupportedOperationException",
  "IndexOutOfBoundsException",
  "ArrayIndexOutOfBoundsException",
  "StringIndexOutOfBoundsException",
  "NoSuchElementException",
  "NullPointerException",
  "KotlinNullPointerException",
  "ArithmeticException",
  "ClassCastException",
  "NumberFormatException",
  "ConcurrentModificationException",
  "IOException",
  "FileNotFoundException",
  "UncheckedIOException",
  "AssertionError",
  "NotImplementedError",
  "TimeoutException",
  "CancellationException",
  "UninitializedPropertyAccessException",
  "SecurityException",
  "InterruptedException",
  "UnknownHostException",
  "SocketException",
  "SocketTimeoutException",
  "URISyntaxException",
  "DateTimeParseException",
  "DateTimeException",
  "IllegalMonitorStateException",
  "NoSuchFileException",
  "CharacterCodingException",
  "ExecutionException",
  "ArrayStoreException",
  "NegativeArraySizeException",
  "CloneNotSupportedException",
  "ReflectiveOperationException",
  "ClassNotFoundException",
  "NoSuchMethodException",
  "NoSuchFieldException",
  "EOFException",
  "MalformedURLException",
  "ParseException",
  "PatternSyntaxException",
  "UnsupportedEncodingException",
  "IllegalCallerException",
]);

const KOTLIN_DECL_LINE =
  /^[ \t]*(?:@\w|(?:private|protected|internal|public|open|sealed|abstract|data|enum|inner|annotation|value|class|interface|object|fun|val|var|typealias)\b)/;

/** End of a Kotlin class's supertype list starting at `:` (before `{`, a blank line, or the next declaration). */
function kotlinBaseEnd(mask: string, colon: number): number {
  let depth = 0;
  let lineStart = -1;
  for (let i = colon + 1; i < mask.length; i++) {
    const ch = mask[i]!;
    if (ch === "(") {
      depth++;
    } else if (ch === ")" && depth > 0) {
      depth--;
    } else if (ch === "{" && depth === 0) {
      return i;
    } else if (ch === "\n") {
      if (lineStart >= 0 && depth === 0 && mask.slice(lineStart, i).trim() === "") return lineStart;
      lineStart = i + 1;
      if (depth === 0) {
        const nl = mask.indexOf("\n", lineStart);
        const line = mask.slice(lineStart, nl < 0 ? mask.length : nl);
        if (KOTLIN_DECL_LINE.test(line)) return lineStart;
      }
    }
  }
  return mask.length;
}

function kotlinDeclarations(lx: Lexed): ClassDeclaration[] {
  const { mask } = lx;
  const out: ClassDeclaration[] = [];
  for (const m of mask.matchAll(/\bclass\s+([A-Za-z_]\w*)/g)) {
    const prev = mask[m.index! - 1];
    if (prev === ":" || prev === ".") continue;
    let k = skipSpaces(mask, m.index! + m[0].length, true);
    if (mask[k] === "<") k = skipSpaces(mask, Math.max(k, closeAngle(mask, k)), true);
    const mods = /^(?:(?:private|protected|internal|public)\s+)?(?:@\w+\s+)*constructor\s*/.exec(mask.slice(k, k + 80));
    if (mods) k += mods[0].length;
    if (mask[k] === "(") {
      const close = closeOf(mask, k);
      if (close < 0) continue;
      k = skipSpaces(mask, close, true);
    }
    if (mask[k] !== ":") {
      out.push({ name: m[1]!, bases: [] });
      continue;
    }
    const end = kotlinBaseEnd(mask, k);
    const bases = splitTop(mask, k + 1, end)
      .map(([s]) => readName(mask, s, ["."])?.name)
      .filter((n): n is string => !!n)
      .map(lastSegment);
    out.push({ name: m[1]!, bases });
  }
  return out;
}

// ---------------------------------------------------------------- languages

const EMPTY = new Set<string>();

export const java = cFamily({
  usesNew: true,
  seps: ["."],
  newlineEnds: false,
  syntax: {},
  pattern: () => null,
  symbols: { cls: /(?<![:.])\b(?:class|interface|enum|record)\s+(?<name>\w+)/, fn: cFamilyFunction },
  builtins: EMPTY,
  runtime: jvmRuntime(true),
});

export const kotlin = cFamily({
  usesNew: false,
  seps: ["."],
  newlineEnds: true,
  syntax: { interpolation: /\$[{A-Za-z_]/ },
  pattern: (raw) =>
    replaceInterpolations(raw, "${", false)
      .replace(/\$[A-Za-z_]\w*/g, "${…}")
      .replaceAll("$${…}", "${…}"),
  symbols: {
    cls: /(?<![:.])\b(?:class|interface|object)\s+(?<name>\w+)/,
    fn: (h) => {
      const m = /\bfun\s+(?:<[^>]*>\s*)?(?:[\w.]+\.)?(\w+)\s*\(/.exec(h);
      return m ? m[1]! : undefined;
    },
  },
  builtins: KOTLIN_BUILTINS,
  declarations: kotlinDeclarations,
  runtime: jvmRuntime(false),
});

export const csharp = cFamily({
  usesNew: true,
  braceInitWithoutParens: true,
  seps: ["."],
  newlineEnds: false,
  syntax: { interpolatingPrefix: /\$/ },
  pattern: (raw) => replaceInterpolations(raw, "{", true).replaceAll("{{", "{").replaceAll("}}", "}"),
  symbols: {
    cls: /(?<![:.])\b(?:class|interface|enum|record|struct)\s+(?:class\s+|struct\s+)?(?<name>\w+)/,
    fn: cFamilyFunction,
  },
  builtins: EMPTY,
  runtime: dotnetRuntime,
});

export const php = cFamily({
  usesNew: true,
  seps: ["\\"],
  newlineEnds: false,
  syntax: { interpolation: /\$[A-Za-z_{]|\{\$/, interpolatingOpen: ['"'], singleQuoteRaw: ["'"] },
  pattern: (raw) =>
    replaceInterpolations(replaceInterpolations(raw, "{$", false), "${", false).replace(
      /\$[A-Za-z_]\w*(?:->\w+|\[[^\]]*\])*/g,
      "${…}",
    ),
  symbols: {
    cls: /\b(?:class|interface|trait|enum)\s+(?<name>\w+)/,
    fn: (h) => {
      const m = /\bfunction\s+&?(\w+)\s*\(/.exec(h);
      if (m) return m[1]!;
      return /\bfunction\s*\(|\bfn\s*\(/.test(h) ? null : undefined;
    },
  },
  builtins: EMPTY,
  runtime: phpRuntime,
});
