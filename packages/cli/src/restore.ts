import { walk, type Node } from "./ast.js";
import { ancestorsAt } from "./failure-marks.js";
import { enclosingSymbol, parseAst } from "./parse-options.js";
import type { Registry } from "./registry.js";
import type { ErrorSite, FileScan } from "./scan-types.js";

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod", "ClassPrivateMethod"]);

/** The name a function has in its own right, not one looked through to from a function around it. */
function ownName(node: Node, parent: Node | undefined, grandparent: Node | undefined): string | null {
  const none = { type: "" } as Node;
  return enclosingSymbol([grandparent && /^Class/.test(grandparent.type) ? grandparent : none, parent && !FUNCTIONS.has(parent.type) ? parent : none, node]);
}

/**
 * Whether a site's `symbol` points at one function only. A registry record names a function, so a
 * code can only come back where that name is unambiguous: not top-level code, not inside an
 * anonymous callback (every route handler looks alike), and not one of several functions with the
 * same name. Only JavaScript, TypeScript, Python and Go can be checked; other languages say no.
 */
function symbolChecker(files: readonly FileScan[]): (site: ErrorSite) => boolean {
  const byFile = new Map(files.map((f) => [f.file, f]));
  const names = new Map<string, Map<string, number>>();
  const programs = new Map<string, Node>();

  return (site) => {
    const scan = byFile.get(site.file);
    if (!scan?.source || site.symbol === null) return false;
    const last = site.symbol.split(".").pop()!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const count = (re: RegExp) => [...scan.source.matchAll(re)].length;
    if (scan.language === "python") return count(new RegExp(`^[ \\t]*(?:async[ \\t]+)?def[ \\t]+${last}\\b`, "gm")) === 1;
    if (scan.language === "go") {
      const before = scan.source.slice(0, site.start);
      const from = [...before.matchAll(/^func\b/gm)].at(-1)?.index;
      // A function literal between the declaration and the error may be what holds it.
      if (from === undefined || /\bfunc[ \t]*\(/.test(before.slice(from + 4).replace(/^[ \t]*\([^)]*\)[ \t]*\w/, ""))) return false;
      return count(new RegExp(`\\bfunc[ \\t]*(?:\\([^)]*\\)[ \\t]*)?${last}[ \\t]*[\\[(]`, "g")) === 1;
    }
    if (scan.language !== undefined) return false;

    let program = programs.get(site.file);
    if (!program) programs.set(site.file, (program = parseAst(site.file, scan.source).program));
    const path = ancestorsAt(program, site.start);
    let i = path.length - 1;
    while (i >= 0 && !FUNCTIONS.has(path[i]!.type)) i--;
    if (i < 0 || ownName(path[i]!, path[i - 1], path[i - 2]) !== site.symbol) return false;
    let found = names.get(site.file);
    if (!found) {
      names.set(site.file, (found = new Map()));
      walk(program, [], (node, ancestors) => {
        if (!FUNCTIONS.has(node.type)) return;
        const name = ownName(node, ancestors.at(-1), ancestors.at(-2));
        if (name !== null) found!.set(name, (found!.get(name) ?? 0) + 1);
      });
    }
    return found.get(site.symbol) === 1;
  };
}

/**
 * Errors that lost their code in an edit, typically a rewrite that dropped the `identify()` wrapper
 * (or the code from a `callsign:failure` comment), and the code each one should get back.
 *
 * A code is returned to an error only when the registry still records the code as active, the code
 * is nowhere in source, and the uncoded error matches the record exactly: same type, file, function,
 * error class and message. The match must be one to one, and the message must be written out in
 * full: without it two different errors in one function look the same, so a new code is safer.
 * The function it names must be unambiguous too (see `symbolChecker`). `files` must be every
 * scanned file in the project.
 */
export function restorableCodes(registry: Registry | null, files: readonly FileScan[]): Map<ErrorSite, string> {
  const out = new Map<ErrorSite, string>();
  if (!registry) return out;
  const key = (e: { type?: string; file: string; symbol: string | null; kind: string | null; message: string | null }) =>
    JSON.stringify([e.type ?? null, e.file, e.symbol, e.kind, e.message]);

  const present = new Set<string>();
  const uncoded = new Map<string, ErrorSite[]>();
  for (const site of files.flatMap((f) => f.sites)) {
    if (site.code !== null) present.add(site.code);
    else {
      const k = key(site);
      uncoded.set(k, [...(uncoded.get(k) ?? []), site]);
    }
  }

  const lost = new Map<string, string[]>();
  for (const [code, entry] of Object.entries(registry.errors)) {
    if (entry.status !== "active" || entry.message === null || present.has(code)) continue;
    const k = key(entry);
    lost.set(k, [...(lost.get(k) ?? []), code]);
  }

  const oneFunction = symbolChecker(files);
  for (const [k, codes] of lost) {
    const candidates = uncoded.get(k);
    if (codes.length === 1 && candidates?.length === 1 && oneFunction(candidates[0]!)) out.set(candidates[0]!, codes[0]!);
  }
  return out;
}
