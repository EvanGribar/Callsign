/**
 * Go: an error made where it is returned or panicked with becomes
 * `callsign.Identify(<error>, "APP-8F29C2A1")`, and the runtime import is added:
 *
 *   return nil, errors.New("not found")
 *   return nil, callsign.Identify(errors.New("not found"), "APP-8F29C2A1")
 *
 * Provably fresh: `errors.New` and `fmt.Errorf` from the standard library (and `New`, `Errorf`,
 * `Newf` from github.com/pkg/errors and github.com/cockroachdb/errors), each of which returns a
 * new error value every call. `Identify` returns an `error` that wraps the original, so
 * `errors.Is`, `errors.As`, `%w` and `Error()` behave as before.
 *
 * A typed error (`&NotFoundError{...}`) cannot carry a code without changing its static type, so
 * it is reported as ambiguous; mark it with `// callsign:failure` or return it through Identify.
 */
import type { Lexed } from "../lexer.js";
import { braceSymbols } from "../symbols.js";
import { closeOf, lastSegment, readName, skipSpaces, splitTop, standsAlone, trim, valueEnd } from "../text.js";
import {
  callShape,
  eolOf,
  findIdentifyCalls,
  literalAt,
  messageOf,
  OTHER,
  RETHROW,
  skip,
  type Classified,
  type DetectInput,
  type FileDetection,
  type NativeDetector,
  type Raise,
} from "./common.js";

const GO_MODULE = "github.com/EvanGribar/Callsign/runtimes/go/callsign";

/** Packages whose constructors return a new error on every call, and those constructors. */
const CONSTRUCTORS: Record<string, string[]> = {
  errors: ["New"],
  fmt: ["Errorf"],
  "github.com/pkg/errors": ["New", "Errorf"],
  "github.com/cockroachdb/errors": ["New", "Newf", "Errorf"],
};

interface GoImport {
  path: string;
  /** The name the package is used by in this file. */
  local: string;
  /** Offsets of the import spec. */
  end: number;
}

function imports(lx: Lexed): { list: GoImport[]; block: { close: number } | null; lastSingle: number } {
  const { mask, source } = lx;
  const list: GoImport[] = [];
  let block: { close: number } | null = null;
  let lastSingle = -1;
  const spec = (s: number, e: number) => {
    const m = /^\s*([\w.]+\s+)?"/.exec(mask.slice(s, e));
    if (!m) return;
    const strAt = s + m[0].length - 1;
    const str = lx.stringAt(strAt);
    if (!str) return;
    const path = source.slice(str.contentStart, str.contentEnd);
    const alias = m[1]?.trim();
    const base = path.split("/").pop()!.replace(/^go-/, "").replace(/\.v\d+$/, "");
    list.push({ path, local: alias ?? (path === GO_MODULE ? "callsign" : base), end: str.end });
  };
  for (const m of mask.matchAll(/^import\s*(\(|(?=[\w."]))/gm)) {
    if (m[1] === "(") {
      const open = m.index! + m[0].length - 1;
      const close = closeOf(mask, open);
      if (close < 0) continue;
      block = { close: close - 1 };
      let from = open + 1;
      for (let k = open + 1; k <= close - 1; k++) {
        if (k === close - 1 || mask[k] === "\n" || mask[k] === ";") {
          spec(from, k);
          from = k + 1;
        }
      }
    } else {
      const s = m.index! + 6;
      const nl = mask.indexOf("\n", s);
      const end = nl < 0 ? mask.length : mask[nl - 1] === "\r" ? nl - 1 : nl;
      spec(s, end);
      lastSingle = end;
    }
  }
  return { list, block, lastSingle };
}

/**
 * Finds the value of a variable that the enclosing top-level function binds exactly once, with
 * `name :=` or `var name =`, in a block that holds the use. A parameter, a named result, a second
 * assignment or `&name` means it is not followed. Each function is read once per name.
 */
function followGo(mask: string): (s: number, e: number) => [number, number] | null {
  let starts: number[] | null = null;
  type Body = { text: string; assigned: { from: number; op: number; target: string }[] };
  const bodies = new Map<number, Body>();
  const names = new Map<string, { at: number; until: number; value: [number, number] } | null>();

  return (s, e) => {
    const name = mask.slice(s, e);
    if (!/^[A-Za-z_]\w*$/.test(name) || name === "nil" || name === "_") return null;
    starts ??= [...mask.matchAll(/^func\b/gm)].map((m) => m.index!);
    // The last top-level `func` before the use.
    let low = 0;
    for (let high = starts.length; low < high; ) {
      const mid = (low + high) >> 1;
      if (starts[mid]! <= s) low = mid + 1;
      else high = mid;
    }
    if (low === 0) return null;
    const from = starts[low - 1]!;
    const key = `${from}\0${name}`;
    let found = names.get(key);
    if (found === undefined) names.set(key, (found = find(name, from)));
    return found && found.at < s && s < found.until ? found.value : null;
  };

  function read(from: number): Body {
    let body = bodies.get(from);
    if (body) return body;
    const closing = /^\}/gm;
    closing.lastIndex = from;
    const text = mask.slice(from, closing.exec(mask)?.index ?? mask.length);
    const assigned: Body["assigned"] = [];
    let start = 0;
    for (let k = 0; k < text.length; k++) {
      const ch = text[k]!;
      if (ch === "\n" || ch === ";" || ch === "{" || ch === "}") start = k + 1;
      else if (ch === "=" && text[k + 1] !== "=" && !/[=!<>+\-*/%&|^]/.test(text[k - 1] ?? "")) {
        const op = text[k - 1] === ":" ? k - 1 : k;
        assigned.push({ from: start, op: k, target: text.slice(start, op).trim() });
      }
    }
    bodies.set(from, (body = { text, assigned }));
    return body;
  }

  function find(name: string, from: number): { at: number; until: number; value: [number, number] } | null {
    const { text, assigned } = read(from);
    const n = `(?<![\\w.])${name}(?!\\w)`;
    if (new RegExp(`&[ \\t]*${n}`).test(text)) return null;
    const body = /\{[ \t]*\r?$/m.exec(text);
    if (!body || new RegExp(n).test(text.slice(0, body.index))) return null;
    // A closure with a parameter of the same name means something else inside it.
    if (new RegExp(`\\bfunc[ \\t]*\\([^)]*${n}`).test(text.slice(body.index))) return null;

    // Every assignment that names it anywhere on the left: `err, m["k"] = two()` rebinds it too.
    const bare = new RegExp(`${n}(?![ \\t]*[.\\[])`);
    const bindings = assigned.filter((a) => bare.test(a.target));
    if (bindings.length !== 1) return null;
    const binding = bindings[0]!;
    const op = text[binding.op - 1] === ":" ? ":=" : "=";
    const plain = op === ":=" ? new RegExp(`^${name}$`) : new RegExp(`^var[ \\t]+${name}(?:[ \\t]+error)?$`);
    if (!plain.test(binding.target)) return null;
    const at = from + binding.from;

    // It can be used only inside the block (or switch case) that declares it.
    let until = from + text.length;
    let depth = 0;
    for (let k = from + binding.op; k < from + text.length; k++) {
      if (mask[k] === "{") depth++;
      else if ((mask[k] === "}" && --depth < 0) || (mask[k] === "\n" && depth === 0 && /^[ \t]*(?:case\b|default[ \t]*:)/.test(mask.slice(k + 1, k + 200)))) {
        until = k;
        break;
      }
    }
    const start = skipSpaces(mask, from + binding.op + 1);
    return { at, until, value: trim(mask, start, valueEnd(mask, start, { newline: true })) };
  }
}

function detect({ lx, identifiers }: DetectInput): FileDetection {
  const { mask, source } = lx;
  const imp = imports(lx);
  const runtime = imp.list.find((i) => i.path === GO_MODULE);
  const ctors = new Map<string, string>(); // `errors.New` as written -> kind
  for (const i of imp.list) {
    for (const fn of CONSTRUCTORS[i.path] ?? []) ctors.set(`${i.local}.${fn}`, `${lastSegment(i.path)}.${fn}`);
  }
  const callees = runtime && runtime.local !== "_" && runtime.local !== "." ? [`${runtime.local}.Identify`] : [];
  const identifyCalls = findIdentifyCalls(lx, callees);
  const syntax = {};

  const classify = (s: number, e: number): Classified => {
    const call = callShape(mask, s, e, ["."]);
    if (call && ctors.has(call.name)) {
      const kind = ctors.get(call.name)!;
      const msg = messageOf(lx, call.args[0], syntax, () => null);
      if (kind.endsWith("f") && msg.message !== null && /%[-+# 0-9.*]*[a-zA-Z]/.test(msg.message.replaceAll("%%", ""))) {
        const p = msg.message.replace(/%%|%[-+# 0-9.*]*[a-zA-Z]/g, (v) => (v === "%%" ? "%" : "${…}"));
        return { type: "site", start: s, end: e, kind, message: null, messagePattern: p.replaceAll("${…}", "").trim() === "" ? null : p };
      }
      return { type: "site", start: s, end: e, kind, message: kind.endsWith("f") && msg.message ? msg.message.replaceAll("%%", "%") : msg.message, messagePattern: null };
    }
    const text = mask.slice(s, e);
    const typed = /^&?\s*([\w.]*(?:Error|Err))\s*\{/.exec(text);
    if (typed && closeOf(mask, s + text.indexOf("{")) === e) {
      return { type: "ambiguous", start: s, end: e, reason: `\`${typed[1]}\` is a typed error: wrapping it would change its static type; return it as an error through ${runtime?.local ?? "callsign"}.Identify by hand, or mark it with // callsign:failure` };
    }
    if (literalAt(lx, s, e)) return skip("primitive", "panic with a string carries no code; panic with an error instead");
    const name = readName(mask, s, ["."]);
    if (name && name.end === e) return skip("rethrow", RETHROW);
    return skip("other", OTHER);
  };

  const variable = followGo(mask);

  /** `err := fmt.Errorf("x") ... return err`: the variable stands for the error it was given. */
  const follow = (s: number, e: number): [number, number] | null => {
    const value = variable(s, e);
    if (!value) return null;
    const [vs, ve] = value;
    if (identifyCalls.some((c) => c.start === vs && c.end === ve)) return value;
    const call = callShape(mask, vs, ve, ["."]);
    return call && ctors.has(call.name) ? value : null;
  };

  /** A returned value worth accounting for: an error constructor, an identify call or a typed error literal. */
  const relevant = (s: number, e: number) => {
    const text = mask.slice(s, e);
    if (follow(s, e)) return true;
    if (identifyCalls.some((c) => c.start === s && c.end === e)) return true;
    const call = callShape(mask, s, e, ["."]);
    if (call && ctors.has(call.name)) return true;
    return /^&?\s*[\w.]*(?:Error|Err)\s*\{/.test(text) && closeOf(mask, s + text.indexOf("{")) === e;
  };

  const raises: Raise[] = [];
  for (const m of mask.matchAll(/\breturn\b/g)) {
    const at = m.index!;
    if (!standsAlone(mask, at, 6)) continue;
    const s = skipSpaces(mask, at + 6);
    const [vs, ve] = trim(mask, s, valueEnd(mask, s, { newline: true }));
    const values = splitTop(mask, vs, ve).filter(([a, b]) => relevant(a, b));
    if (values.length) raises.push({ start: at, values });
  }
  for (const m of mask.matchAll(/\bpanic\s*\(/g)) {
    const at = m.index!;
    if (!standsAlone(mask, at, 5)) continue;
    const open = at + m[0].length - 1;
    const close = closeOf(mask, open);
    if (close < 0) continue;
    const [vs, ve] = trim(mask, open + 1, close - 1);
    raises.push(ve > vs ? { start: at, values: [[vs, ve]] } : { start: at, values: [], bare: true });
  }

  const local = runtime?.local && runtime.local !== "_" && runtime.local !== "." ? runtime.local : identifiers().has("callsign") ? "callsignrt" : "callsign";
  const eol = eolOf(source);
  let importEdit: { at: number; text: string } | null = null;
  if (!runtime || local !== runtime.local) {
    const spec = `${local === "callsign" ? "" : `${local} `}"${GO_MODULE}"`;
    // Like goimports: a module import goes in its own group after standard-library-only imports.
    const stdOnly = imp.list.every((i) => !i.path.split("/")[0]!.includes("."));
    if (imp.block) importEdit = { at: imp.block.close, text: `${stdOnly && imp.list.length ? eol : ""}\t${spec}${eol}` };
    else if (imp.lastSingle >= 0) importEdit = { at: imp.lastSingle, text: `${eol}import ${spec}` };
    else {
      const pkg = /^package\s+\w+[^\r\n]*/m.exec(mask);
      const at = pkg ? pkg.index + pkg[0].length : 0;
      importEdit = { at, text: `${eol}${eol}import ${spec}` };
    }
    // Inside a block, the closing paren may share a line with the last spec: keep it on its own line.
    if (imp.block && source[imp.block.close - 1] !== "\n") importEdit.text = `${eol}${importEdit.text}`;
  }

  return {
    raises,
    identifyCalls,
    classify,
    follow,
    instrument: { wrap: (expr, code) => `${local}.Identify(${expr}, "${code}")`, importEdit },
    symbol: braceSymbols(mask, {
      cls: /(?!)/,
      fn: (h) => {
        const m = /\bfunc\s*(?:\(\s*\w*\s*\*?\s*(\w+)(?:\[[^\]]*\])?\s*\))?\s*(\w+)?\s*(?:\[[^\]]*\])?\s*\(/.exec(h);
        if (!m) return undefined;
        if (!m[2]) return null;
        return m[1] ? `${m[1]}.${m[2]}` : m[2];
      },
    }),
  };
}

export const go: NativeDetector = { builtins: new Set(), detect };

