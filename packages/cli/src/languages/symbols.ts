/**
 * The enclosing function of an offset (the registry's `symbol`), in languages Babel does not
 * read. Like the JavaScript version it is best effort: a method is `Class.method`, a function is
 * its name, and anonymous functions are looked through to the named one around them.
 */
import { indentAt, lineStartOf } from "./text.js";

export type SymbolFinder = (offset: number) => string | null;

interface Frame {
  start: number;
  end: number;
  kind: "function" | "class" | "other";
  name: string | null;
}

const CONTROL =
  /^(?:if|else|for|foreach|while|do|switch|case|catch|try|finally|using|lock|fixed|synchronized|when|return|throw|new|get|set|init|add|remove|unchecked|checked|unsafe|static|match|loop|select|defer|go)\b/;

export interface BraceRules {
  /** Matches a class-like header; group `name` is its name. */
  cls: RegExp;
  /** Reads a function name from a header (which ends just before `{`), or undefined for none. */
  fn: (header: string) => string | null | undefined;
}

function lastMatch(re: RegExp, text: string): RegExpExecArray | null {
  const global = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
  let last: RegExpExecArray | null = null;
  for (let m = global.exec(text); m; m = global.exec(text)) last = m;
  return last;
}

/** Function names for brace languages: `{`-delimited bodies with a header before each. */
export function braceSymbols(mask: string, rules: BraceRules): SymbolFinder {
  const frames: Frame[] = [];
  const stack: { at: number; frame: Frame }[] = [];
  let boundary = 0;
  for (let k = 0; k < mask.length; k++) {
    const ch = mask[k]!;
    if (ch === "{") {
      const header = mask.slice(boundary, k).replace(/\s+/g, " ").trim();
      const frame: Frame = { start: k, end: mask.length, kind: "other", name: null };
      // Languages without semicolons (Kotlin, Swift) can run several declarations into one header,
      // as in `class E(m: String) : Exception(m)` followed by `class Orders {`: the last one opens the brace.
      const cls = lastMatch(rules.cls, header);
      if (cls?.groups?.name && !/[=(:.]\s*$/.test(header.slice(0, cls.index))) {
        frame.kind = "class";
        frame.name = cls.groups.name;
      } else {
        const fn = rules.fn(header);
        if (fn !== undefined) {
          frame.kind = "function";
          frame.name = fn;
        }
      }
      stack.push({ at: k, frame });
      frames.push(frame);
      boundary = k + 1;
    } else if (ch === "}") {
      const top = stack.pop();
      if (top) top.frame.end = k + 1;
      boundary = k + 1;
    } else if (ch === ";") {
      boundary = k + 1;
    }
  }
  return (offset) => {
    const around = frames.filter((f) => f.start <= offset && offset < f.end);
    for (let i = around.length - 1; i >= 0; i--) {
      const f = around[i]!;
      if (f.kind !== "function" || !f.name) continue;
      const cls = around
        .slice(0, i)
        .reverse()
        .find((c) => c.kind === "class" && c.name);
      return cls && !f.name.includes(".") ? `${cls.name}.${f.name}` : f.name;
    }
    return null;
  };
}

/** True when `=` (not `==`, `!=`, `<=`, `>=`, `=>`) appears outside parentheses. */
function hasTopLevelEquals(text: string): boolean {
  let depth = 0;
  for (let k = 0; k < text.length; k++) {
    const ch = text[k]!;
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (
      depth === 0 &&
      ch === "=" &&
      text[k + 1] !== "=" &&
      text[k + 1] !== ">" &&
      !/[=!<>]/.test(text[k - 1] ?? "")
    )
      return true;
  }
  return false;
}

/** The last `name(` at bracket depth 0 of a C-family method header, skipping control statements and lambdas. */
export function cFamilyFunction(header: string): string | null | undefined {
  const h = header.replace(/^(?:@\w+(?:\.\w+)*(?:\s*\([^)]*\))?\s*|\[[^\]]*\]\s*)+/, "");
  if (CONTROL.test(h) || /=>|->/.test(h) || /^\(/.test(h)) return /=>|->/.test(h) || /^\(/.test(h) ? null : undefined;
  if (hasTopLevelEquals(h)) return undefined;
  // `Foo(int x) : base(x)` (C# constructor initializer): the name is before the colon.
  const cut = h.replace(/\)\s*:\s*(?:base|this)\s*\(.*$/, ")");
  let depth = 0;
  let last: string | null = null;
  for (let k = 0; k < cut.length; k++) {
    const ch = cut[k]!;
    if (ch === "(") {
      if (depth === 0) {
        const m = /([A-Za-z_][\w]*)\s*(?:<[^<>]*(?:<[^<>]*>[^<>]*)*>)?\s*$/.exec(cut.slice(0, k));
        if (m && !CONTROL.test(m[1]!)) last = m[1]!;
      }
      depth++;
    } else if (ch === ")") depth--;
  }
  return last ?? undefined;
}

/**
 * Function names for indentation languages (Python, Ruby): the nearest `def` above the offset
 * that is indented less than the offset's line, and the class around that `def`.
 */
export function indentSymbols(text: string, def: RegExp, cls: RegExp): SymbolFinder {
  type Head = { start: number; indent: number; kind: "def" | "class"; name: string };
  const heads: Head[] = [];
  let at = 0;
  for (const line of text.split("\n")) {
    const d = def.exec(line);
    const c = d ? null : cls.exec(line);
    if (d?.groups?.name) heads.push({ start: at, indent: indentAt(text, at), kind: "def", name: d.groups.name });
    else if (c?.groups?.name) heads.push({ start: at, indent: indentAt(text, at), kind: "class", name: c.groups.name });
    at += line.length + 1;
  }
  return (offset) => {
    const lineStart = lineStartOf(text, offset);
    let indent = indentAt(text, lineStart);
    let fn: Head | null = null;
    const classes: string[] = [];
    for (let i = heads.length - 1; i >= 0; i--) {
      const h = heads[i]!;
      if (h.start >= lineStart || h.indent >= indent) continue;
      if (h.kind === "def" && !fn && classes.length === 0) fn = h;
      else if (h.kind === "class" && fn) classes.unshift(h.name);
      indent = h.indent;
      if (indent === 0) break;
    }
    if (!fn) return null;
    return classes.length && !fn.name.includes(".") ? `${classes[classes.length - 1]}.${fn.name}` : fn.name;
  };
}
