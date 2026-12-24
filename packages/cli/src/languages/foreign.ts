/**
 * Scanning a file in any language other than JavaScript and TypeScript.
 *
 * Every language in the catalog gets failure marks (`callsign:failure`) and `callsign-ignore`
 * comments. A language with a native detector also gets its error sites found, classified and
 * accounted for exactly like JavaScript's: identified, ready for a code, ambiguous, or skipped
 * with a reason. The result is the same `FileScan` the rest of Callsign already works with, so
 * the registry, `check`, `generate`, `inspect`, `diff` and manifests need no language logic.
 */
import { collectMarks, markToSite } from "../failure-marks.js";
import type { Node } from "../ast.js";
import type { AmbiguousSite, ErrorSite, FileScan, ForeignIndex } from "../scan-types.js";
export type { ForeignIndex } from "../scan-types.js";
import type { SkipKind, ThrowAccount } from "../throws.js";
import { languageById, type LanguageSpec } from "./catalog.js";
import { lex, type Lexed } from "./lexer.js";
import { csharp, java, kotlin, php } from "./native/cfamily.js";
import type { ClassDeclaration, Classified, FileDetection, NativeDetector } from "./native/common.js";
import { go } from "./native/go.js";
import { python } from "./native/python.js";
import { ruby } from "./native/ruby.js";
import { braceSymbols, cFamilyFunction, type SymbolFinder } from "./symbols.js";
import { identifiersIn, lastSegment } from "./text.js";

/** A function keyword (`fn`, `func`, `fun`, `function`, `def`, `proc`) names the function; otherwise a C-family header. */
function keywordFunction(header: string): string | null | undefined {
  const m = /(?:^|[\s;}])(?:fn|func|fun|function|def|proc)\s+(?:\([^)]*\)\s*)?(\w+)\s*[<([]/.exec(header);
  if (m) return m[1]!;
  return cFamilyFunction(header);
}

const DETECTORS: Record<string, NativeDetector> = { python, go, java, kotlin, csharp, php, ruby };

export interface ForeignFacts {
  language: string;
  declarations: ClassDeclaration[];
}

/** What one file contributes to the project's index: the classes it declares. */
export function foreignFacts(source: string, lang: LanguageSpec, prelexed?: Lexed): ForeignFacts {
  const detector = lang.native ? DETECTORS[lang.native] : undefined;
  if (!detector?.declarations) return { language: lang.id, declarations: [] };
  return { language: lang.id, declarations: detector.declarations(prelexed ?? lex(source, lang)) };
}

/** Pass 1 helper: collects foreign facts and returns the `Lexed` result when lexing was needed. */
export function collectForeignFacts(source: string, lang: LanguageSpec): { facts: ForeignFacts; lx?: Lexed } {
  const detector = lang.native ? DETECTORS[lang.native] : undefined;
  if (!detector?.declarations) return { facts: { language: lang.id, declarations: [] } };
  const lx = lex(source, lang);
  return { facts: { language: lang.id, declarations: detector.declarations(lx) }, lx };
}

/**
 * A class is an exception class when it is configured as one, or declared in the project with an
 * exception class as a base (every declaration of that name must be), or built into the language.
 */
export function buildForeignIndex(facts: ForeignFacts[], configured: Record<string, string[]> = {}): ForeignIndex {
  const declared = new Map<string, Map<string, ClassDeclaration[]>>();
  for (const f of facts) {
    let byName = declared.get(f.language);
    if (!byName) declared.set(f.language, (byName = new Map()));
    for (const d of f.declarations) byName.set(d.name, [...(byName.get(d.name) ?? []), d]);
  }
  const cache = new Map<string, boolean>();
  const isErrorClass = (language: string, name: string, options: { builtins?: boolean } = {}): boolean => {
    const builtins = options.builtins !== false;
    const key = `${language}\0${name}\0${builtins}`;
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    cache.set(key, false); // cycles resolve to "not proven"
    const detector = DETECTORS[languageById(language)?.native ?? ""];
    const conf = configured[language] ?? [];
    const last = lastSegment(name);
    let result: boolean;
    if (conf.includes(name) || conf.includes(last)) result = true;
    else {
      const decls = declared.get(language)?.get(last);
      if (decls?.length) result = decls.every((d) => d.bases.some((b) => isErrorClass(language, b)));
      else result = builtins && !!detector && (detector.builtins.has(name) || detector.builtins.has(last));
    }
    cache.set(key, result);
    return result;
  };
  return { isErrorClass };
}

const IGNORE_COMMENT = /^\s*\*?\s*callsign-ignore\b/;

const truncate = (text: string) => {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > 80 ? `${t.slice(0, 77)}...` : t;
};

/** Scan one file in a language from the catalog. Without `index`, only the file's own classes are known. */
export function scanForeign(file: string, source: string, lang: LanguageSpec, index?: ForeignIndex, prelexed?: Lexed): FileScan {
  const lx = prelexed ?? lex(source, lang);
  const detector = lang.native ? DETECTORS[lang.native] : undefined;
  const own = index ?? buildForeignIndex([foreignFacts(source, lang, lx)]);
  let used: Set<string> | null = null;
  let mask: string | null = lx.mask;
  const identifiers = (): ReadonlySet<string> => {
    if (used === null) {
      used = identifiersIn(mask!);
      mask = null;
    }
    return used;
  };
  const detection = detector?.detect({ file, lx, isErrorClass: (name, options) => own.isErrorClass(lang.id, name, options), identifiers }) ?? null;
  const symbol: SymbolFinder = detection?.symbol ?? braceSymbols(lx.mask, { cls: /(?<![:.])\b(?:class|struct|impl|trait|interface|object|module|enum)\s+(?<name>\w+)/, fn: keywordFunction });

  const ignoreLines = new Set<number>();
  for (const c of lx.comments) if (IGNORE_COMMENT.test(c.value)) ignoreLines.add(c.loc.end.line);
  const ignored = (offset: number) => {
    const { line } = lx.position(offset);
    return ignoreLines.has(line) || ignoreLines.has(line - 1);
  };

  const sites: ErrorSite[] = [];
  const ambiguous: AmbiguousSite[] = [];
  const throws: ThrowAccount[] = [];
  if (detection) collectSites(file, lx, detection, symbol, ignored, sites, ambiguous, throws);

  for (const m of collectMarks(lx.comments as unknown as Node[], source)) {
    sites.push(markToSite(file, m, symbol(m.anchor)));
  }

  sites.sort((a, b) => a.start - b.start);
  ambiguous.sort((a, b) => a.line - b.line || a.column - b.column);
  return {
    file,
    source,
    sites,
    ambiguous,
    throws,
    identifyLocal: null,
    isNameFree: (name) => !identifiers().has(name),
    importInsertAt: 0,
    importInsertPrefix: "",
    importInsertSuffix: "",
    moduleKind: "unknown",
    language: lang.id,
    instrument: detection?.instrument ?? null,
  };
}

function collectSites(
  file: string,
  lx: Lexed,
  detection: FileDetection,
  symbol: SymbolFinder,
  ignored: (offset: number) => boolean,
  sites: ErrorSite[],
  ambiguous: AmbiguousSite[],
  throws: ThrowAccount[],
): void {
  const { source } = lx;
  const at = (offset: number) => ({ file, ...lx.position(offset) });

  // Identified: every identify(<error>, "CODE") call, wherever it is.
  for (const call of detection.identifyCalls) {
    if (call.code === null) continue;
    const c = detection.classify(call.innerStart, call.innerEnd);
    sites.push({
      ...at(call.start),
      kind: c.type === "site" ? c.kind : null,
      symbol: symbol(call.start),
      message: c.type === "site" ? c.message : null,
      messagePattern: c.type === "site" ? c.messagePattern : null,
      code: call.code,
      start: call.innerStart,
      end: call.innerEnd,
      identifyUsable: true,
      codeStart: call.codeStart,
      codeEnd: call.codeEnd,
    });
  }

  for (const raise of detection.raises) {
    const pos = at(raise.start);
    const valueText = raise.values.map(([s, e]) => source.slice(s, e)).join(", ");
    const base = { ...pos, symbol: symbol(raise.start), expression: truncate(valueText) };
    const skipped = (skipKind: SkipKind, reason: string): ThrowAccount => ({ ...base, outcome: "skipped", skipKind, reason, codes: [] });
    if (raise.bare) {
      throws.push(skipped("rethrow", "re-raises the error being handled"));
      continue;
    }
    if (ignored(raise.start) || raise.values.some(([s]) => ignored(s))) {
      throws.push(skipped("ignored", "the line is marked callsign-ignore"));
      continue;
    }
    const mine: ErrorSite[] = [];
    const myAmbiguous: AmbiguousSite[] = [];
    let firstSkip: Classified | null = null;
    for (const value of raise.values) {
      // A variable that holds one new error stands for the expression that created it.
      const [s, e] = detection.follow?.(...value) ?? value;
      if (s !== value[0] && ignored(s)) {
        firstSkip ??= { type: "skip", skipKind: "ignored", reason: "the line is marked callsign-ignore" };
        continue;
      }
      const inside = detection.identifyCalls.filter((c) => c.start >= s && c.end <= e);
      if (inside.length) {
        mine.push(...sites.filter((x) => x.code !== null && inside.some((c) => c.innerStart === x.start)));
        continue;
      }
      const c = detection.classify(s, e);
      if (c.type === "site") {
        // The same variable raised twice is still one error.
        const known = sites.find((x) => x.start === c.start);
        if (known) {
          mine.push(known);
          continue;
        }
        const site: ErrorSite = {
          ...at(c.start),
          kind: c.kind,
          symbol: symbol(c.start),
          message: c.message,
          messagePattern: c.messagePattern,
          code: null,
          start: c.start,
          end: c.end,
          identifyUsable: true,
          codeStart: null,
          codeEnd: null,
          ...(c.wrapText !== undefined ? { wrapText: c.wrapText } : {}),
        };
        sites.push(site);
        mine.push(site);
      } else if (c.type === "ambiguous") {
        const a: AmbiguousSite = { ...at(c.start), symbol: symbol(c.start), expression: truncate(source.slice(c.start, c.end)), reason: c.reason };
        ambiguous.push(a);
        myAmbiguous.push(a);
      } else firstSkip ??= c;
    }
    if (myAmbiguous.length) throws.push({ ...base, outcome: "ambiguous", skipKind: null, reason: myAmbiguous[0]!.reason, codes: [] });
    else if (mine.length) {
      const codes = mine.map((s) => s.code).filter((c): c is string => c !== null);
      const registered = codes.length === mine.length;
      throws.push({ ...base, outcome: registered ? "registered" : "unregistered", skipKind: null, reason: null, codes: registered ? codes : [] });
    } else if (firstSkip?.type === "skip") throws.push(skipped(firstSkip.skipKind, firstSkip.reason));
  }
}
