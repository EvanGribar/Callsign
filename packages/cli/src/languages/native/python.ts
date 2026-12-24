/**
 * Python: `raise ValueError("...")` becomes `raise identify(ValueError("..."), "APP-8F29C2A1")`,
 * with `from callsign import identify` added once per file.
 *
 * Provably fresh: calling a built-in exception class, or a class declared in the project that
 * inherits from one (or one listed under `errorClasses.python` in the config). `raise ValueError`
 * without a call also creates a new instance, so it is wrapped as `ValueError()`.
 */
import type { Lexed } from "../lexer.js";
import { indentSymbols } from "../symbols.js";
import { closeOf, indentAt, lastSegment, lineStartOf, readName, skipSpaces, splitTop, standsAlone, trim, valueEnd } from "../text.js";
import {
  callShape,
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

const PYTHON_RUNTIME = "callsign";

const BUILTINS = new Set([
  "BaseException", "Exception", "ArithmeticError", "AssertionError", "AttributeError", "BlockingIOError", "BrokenPipeError",
  "BufferError", "ChildProcessError", "ConnectionAbortedError", "ConnectionError", "ConnectionRefusedError",
  "ConnectionResetError", "EOFError", "EnvironmentError", "FileExistsError", "FileNotFoundError", "FloatingPointError",
  "GeneratorExit", "IOError", "ImportError", "IndentationError", "IndexError", "InterruptedError", "IsADirectoryError",
  "KeyError", "KeyboardInterrupt", "LookupError", "MemoryError", "ModuleNotFoundError", "NameError", "NotADirectoryError",
  "NotImplementedError", "OSError", "OverflowError", "PermissionError", "ProcessLookupError", "RecursionError",
  "ReferenceError", "RuntimeError", "StopAsyncIteration", "StopIteration", "SyntaxError", "SystemError", "SystemExit",
  "TabError", "TimeoutError", "TypeError", "UnboundLocalError", "UnicodeDecodeError", "UnicodeEncodeError", "UnicodeError",
  "UnicodeTranslateError", "ValueError", "ZeroDivisionError", "ExceptionGroup", "BaseExceptionGroup", "PythonFinalizationError",
  "Warning", "UserWarning", "DeprecationWarning", "RuntimeWarning",
]);

/** Names this file imports (`from m import A, B as C`, `import m as n`): they are not the built-ins. */
function importedNames(mask: string): Set<string> {
  const names = new Set<string>();
  for (const m of mask.matchAll(/^[ \t]*from[ \t]+[\w.]+[ \t]+import[ \t]+(\([^)]*\)|[^\n;]+)/gm)) {
    for (const part of m[1]!.replace(/[()\\]/g, " ").split(",")) {
      const p = /^\s*(\w+)(?:\s+as\s+(\w+))?\s*$/.exec(part);
      if (p) names.add(p[2] ?? p[1]!);
    }
  }
  return names;
}

const SEPS = ["."];
const SYNTAX = { interpolatingPrefix: /[fFtT]/ };
const pattern = (raw: string) => replaceInterpolations(raw, "{", true).replaceAll("{{", "{").replaceAll("}}", "}");

function declarations(lx: Lexed): ClassDeclaration[] {
  const out: ClassDeclaration[] = [];
  for (const m of lx.mask.matchAll(/^[ \t]*class[ \t]+([A-Za-z_]\w*)[ \t]*(\(|:)/gm)) {
    const name = m[1]!;
    if (m[2] !== "(") {
      out.push({ name, bases: [] });
      continue;
    }
    const open = m.index! + m[0].length - 1;
    const close = closeOf(lx.mask, open);
    if (close < 0) continue;
    const bases = splitTop(lx.mask, open + 1, close - 1)
      .map(([s, e]) => lx.mask.slice(s, e).trim())
      .filter((b) => !b.includes("="))
      .map((b) => lastSegment(b.replace(/\[.*$/s, "")));
    out.push({ name, bases });
  }
  return out;
}

/** How this file imports `identify`: the callee names that mean it. */
function identifyImports(mask: string): { callees: string[]; module: string | null } {
  const callees: string[] = [];
  let module: string | null = null;
  for (const m of mask.matchAll(/^[ \t]*from[ \t]+callsign[ \t]+import[ \t]+(\([^)]*\)|[^\n;]+)/gm)) {
    for (const part of m[1]!.replace(/[()\\]/g, " ").split(",")) {
      const p = /^\s*identify(?:\s+as\s+(\w+))?\s*$/.exec(part);
      if (p) callees.push(p[1] ?? "identify");
    }
  }
  for (const m of mask.matchAll(/^[ \t]*import[ \t]+([^\n;]+)/gm)) {
    for (const part of m[1]!.split(",")) {
      const p = /^\s*callsign(?:\s+as\s+(\w+))?\s*$/.exec(part);
      if (p) {
        module = p[1] ?? "callsign";
        callees.push(`${module}.identify`);
      }
    }
  }
  return { callees, module };
}

/** After the last top-level import, else after the module docstring and leading comments. */
function importPoint(lx: Lexed): number {
  const { mask, source } = lx;
  let at = -1;
  for (const m of mask.matchAll(/^(?:import|from)[ \t]+[^\r\n]*/gm)) {
    let end = m.index! + m[0].length;
    const paren = m[0].indexOf("(");
    if (paren >= 0) {
      const close = closeOf(mask, m.index! + paren);
      if (close > 0) end = close;
    }
    while (end > 0 && mask[end - 1] === "\\" && end < mask.length) {
      const nextStart = end + (mask[end] === "\r" ? 2 : 1);
      const nl = mask.indexOf("\n", nextStart);
      end = nl < 0 ? mask.length : mask[nl - 1] === "\r" ? nl - 1 : nl;
    }
    at = end;
  }
  if (at >= 0) {
    const nl = source.indexOf("\n", at);
    return nl < 0 ? source.length : nl + 1;
  }
  // No import: after a shebang/encoding comment block and a module docstring.
  let k = 0;
  for (;;) {
    const s = skipSpaces(mask, k, true);
    const str = lx.stringAt(s);
    if (str && mask.slice(0, s).trim() === "" && /^"""|^'''|^"|^'/.test(str.open)) {
      const nl = source.indexOf("\n", str.end);
      k = nl < 0 ? source.length : nl + 1;
      continue;
    }
    // Leading comment lines (shebang, encoding, license) stay above; a blank line or code ends them.
    const lineEnd = source.indexOf("\n", k);
    const line = source.slice(k, lineEnd < 0 ? source.length : lineEnd);
    if (k < source.length && line.trim() !== "" && mask.slice(k, lineEnd < 0 ? mask.length : lineEnd).trim() === "") {
      k = lineEnd < 0 ? source.length : lineEnd + 1;
      continue;
    }
    return k;
  }
}

/** The functions of a file: where each `def` starts, its parameter list, and where its body ends. */
function functionRanges(mask: string): { start: number; end: number; params: [number, number] }[] {
  const out: { start: number; end: number; params: [number, number] }[] = [];
  for (const m of mask.matchAll(/^[ \t]*(?:async[ \t]+)?def[ \t]+\w+[^(\n]*\(/gm)) {
    const open = m.index! + m[0].length - 1;
    const close = closeOf(mask, open);
    if (close < 0) continue;
    const indent = indentAt(mask, m.index!);
    let depth = 0;
    let end = mask.length;
    for (let k = close; k < mask.length; k++) {
      const ch = mask[k]!;
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      else if (ch === ")" || ch === "]" || ch === "}") depth--;
      else if (ch === "\n" && depth === 0) {
        const next = mask.indexOf("\n", k + 1);
        const line = mask.slice(k + 1, next < 0 ? mask.length : next);
        if (line.trim() !== "" && indentAt(mask, k + 1) <= indent) {
          end = k;
          break;
        }
      }
    }
    out.push({ start: m.index!, end, params: [open, close] });
  }
  return out;
}

/** Offsets of each assignment `=` outside brackets, with the text it assigns to. */
function assignments(text: string): { at: number; from: number; target: string }[] {
  const out: { at: number; from: number; target: string }[] = [];
  let depth = 0;
  let from = 0;
  for (let k = 0; k < text.length; k++) {
    const ch = text[k]!;
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (depth > 0) continue;
    else if (ch === "\n" || ch === ";") {
      if (ch === ";" || text[k - 1] !== "\\") from = k + 1;
    } else if (ch === "=" && text[k + 1] !== "=" && !/[=!<>:+\-*/%&|^@]/.test(text[k - 1] ?? "")) {
      // `if x: err = ...` assigns to `err`, not to the condition.
      const raw = text.slice(from, k);
      const header = /^[ \t]*(?:if|elif|else|while|try|except|finally|with|for)\b[^\n]*:(?=[^:\n]*$)/.exec(raw);
      const start = from + (header?.[0].length ?? 0);
      out.push({ at: k, from: start, target: text.slice(start, k).trim() });
    }
  }
  return out;
}

/**
 * Finds the value of a variable that is bound exactly once, by a plain assignment earlier in the same
 * function (or both at module level). Anything that could bind it a second way (a parameter, a loop,
 * `as`, unpacking, `global`, `def`, ...) means it is not followed. Each scope is read once per name.
 */
function followPython(mask: string): (s: number, e: number) => [number, number] | null {
  let functions: ReturnType<typeof functionRanges> | null = null;
  const scopes = new Map<number, { text: string; assigned: ReturnType<typeof assignments> }>();
  const names = new Map<string, { at: number; value: [number, number] } | null>();

  return (s, e) => {
    const name = mask.slice(s, e);
    if (!/^[A-Za-z_]\w*$/.test(name)) return null;
    functions ??= functionRanges(mask);
    const scopeOf = (offset: number) => functions!.filter((f) => f.start <= offset && offset < f.end).at(-1);
    const scope = scopeOf(s);
    const from = scope?.start ?? 0;
    const key = `${from}\0${name}`;
    let found = names.get(key);
    if (found === undefined) names.set(key, (found = find(name, scope, from, scopeOf)));
    return found && found.at < s ? found.value : null;
  };

  function find(
    name: string,
    scope: ReturnType<typeof functionRanges>[number] | undefined,
    from: number,
    scopeOf: (offset: number) => unknown,
  ): { at: number; value: [number, number] } | null {
    let read = scopes.get(from);
    if (!read) {
      const text = mask.slice(from, scope?.end ?? mask.length);
      scopes.set(from, (read = { text, assigned: assignments(text) }));
    }
    const n = `(?<![\\w.])${name}(?!\\w)`;
    const rebinds = [
      `\\bfor\\b[^\\n:]*${n}[^\\n]*?\\bin\\b`,
      `\\bas[ \\t]+\\(?[ \\t]*${n}`,
      `${n}[ \\t]*(?::=|(?:\\*\\*|//|>>|<<|[-+*/%&|^@])=)`,
      `^[ \\t]*(?:global|nonlocal|del|import|from|case)\\b[^\\n]*${n}`,
      `\\b(?:def|class)[ \\t]+${name}\\b`,
    ];
    if (rebinds.some((r) => new RegExp(r, "m").test(read.text))) return null;
    // A module-level name can be rebound from any function.
    if (!scope && new RegExp(`^[ \\t]*global\\b[^\\n]*${n}`, "m").test(mask)) return null;
    if (scope && new RegExp(n).test(mask.slice(scope.params[0], scope.params[1]))) return null;

    // Every assignment that names it anywhere in its target, however the target is shaped.
    const bare = new RegExp(`${n}(?![ \\t]*[.\\[])`);
    const bindings = read.assigned.filter((a) => bare.test(a.target));
    if (bindings.length !== 1) return null;
    const binding = bindings[0]!;
    if (!new RegExp(`^${name}(?:[ \\t]*:[^\\n]*)?$`).test(binding.target) || scopeOf(from + binding.from) !== scope) return null;
    const start = skipSpaces(mask, from + binding.at + 1);
    return { at: from + binding.from, value: trim(mask, start, valueEnd(mask, start, { newline: true })) };
  }
}

function detect({ lx, isErrorClass: isErrorClass_, identifiers }: DetectInput): FileDetection {
  const { mask, source } = lx;
  const imports = identifyImports(mask);
  const identifyCalls = findIdentifyCalls(lx, imports.callees);
  const imported = importedNames(mask);
  // `from requests.exceptions import ConnectionError` is not the built-in ConnectionError.
  const isErrorClass = (name: string) => isErrorClass_(name, { builtins: !imported.has(name.split(".")[0]!) });

  const classify = (s: number, e: number): Classified => {
    const call = callShape(mask, s, e, SEPS);
    if (call) {
      const kind = lastSegment(call.name);
      if (isErrorClass(call.name)) {
        const first = call.args.find(([a, b]) => !/^\w+\s*=[^=]/.test(mask.slice(a, b)) && !mask.slice(a, b).startsWith("*"));
        return { type: "site", start: s, end: e, kind, ...messageOf(lx, call.args[0] === first ? first : undefined, SYNTAX, pattern) };
      }
      return {
        type: "ambiguous",
        start: s,
        end: e,
        reason: /^[A-Z]/.test(kind)
          ? `\`${call.name}\` is not a known exception class (a built-in, a class in this project that inherits from one, or one listed in errorClasses.python)`
          : "the function is not an exception class, so it may return an existing exception",
      };
    }
    const name = readName(mask, s, SEPS);
    if (name && name.end === e) {
      if (isErrorClass(name.name)) return { type: "site", start: s, end: e, kind: lastSegment(name.name), message: null, messagePattern: null, wrapText: `${source.slice(s, e)}()` };
      return skip("rethrow", RETHROW);
    }
    if (literalAt(lx, s, e)) return skip("primitive", "a string cannot be raised; raise an exception instead");
    return skip("other", OTHER);
  };

  const variable = followPython(mask);

  /** `err = ValueError("x") ... raise err`: the variable stands for the error it was given. */
  const follow = (s: number, e: number): [number, number] | null => {
    const value = variable(s, e);
    if (!value) return null;
    const [vs, ve] = value;
    if (identifyCalls.some((c) => c.start === vs && c.end === ve)) return value;
    const call = callShape(mask, vs, ve, SEPS);
    return call && isErrorClass(call.name) ? value : null;
  };

  const raises: Raise[] = [];
  for (const m of mask.matchAll(/\braise\b/g)) {
    const at = m.index!;
    if (!standsAlone(mask, at, 5)) continue;
    const before = mask.slice(lineStartOf(mask, at), at).trim();
    if (before !== "" && !before.endsWith(":") && !before.endsWith(";")) continue;
    const s = skipSpaces(mask, at + 5);
    const end = valueEnd(mask, s, { newline: true, stopWords: ["from"] });
    const [vs, ve] = trim(mask, s, end);
    if (ve <= vs) raises.push({ start: at, values: [], bare: true });
    else raises.push({ start: at, values: [[vs, ve]] });
  }

  const alreadyImported = imports.callees.length > 0;
  const local =
    imports.callees.find((c) => !c.includes(".")) ??
    imports.callees[0] ??
    (identifiers().has("identify") ? (identifiers().has("callsign_identify") ? "_callsign_identify" : "callsign_identify") : "identify");
  const eol = eolOf(source);
  const importEdit = alreadyImported
    ? null
    : { at: importPoint(lx), text: `from ${PYTHON_RUNTIME} import identify${local === "identify" ? "" : ` as ${local}`}${eol}` };

  return {
    raises,
    identifyCalls,
    classify,
    follow,
    instrument: { wrap: (expr, code) => `${local}(${expr}, "${code}")`, importEdit },
    symbol: indentSymbols(mask, /^\s*(?:async\s+)?def\s+(?<name>\w+)/, /^\s*class\s+(?<name>\w+)/),
  };
}

export const python: NativeDetector = { builtins: BUILTINS, declarations, detect };
