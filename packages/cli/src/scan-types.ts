import type { ErrorIndex } from "./errors.js";
import type { FailureReport } from "./failures.js";
import type { Instrument } from "./languages/native/common.js";
import type { ThrowAccount } from "./throws.js";

/** Exception classes known across the project, per language. */
export interface ForeignIndex {
  /** `builtins: false` when the file imports the name, so a built-in of the same name does not count. */
  isErrorClass(language: string, name: string, options?: { builtins?: boolean }): boolean;
}

export interface ErrorSite {
  /** Project-relative path with forward slashes. */
  file: string;
  /** 1-based line and column of the error expression. */
  line: number;
  column: number;
  /** Constructor name (e.g. "Error"), or null when identify() wraps a non-constructor expression. */
  kind: string | null;
  /** Enclosing function/method name when determinable. */
  symbol: string | null;
  /** Static message text when the first argument is a plain string. */
  message: string | null;
  /**
   * For a template literal message with substitutions (`Order ${id} not found`): its fixed text with
   * each substitution shown as `${…}`. Informational only: never stored in the registry. `message` stays null.
   */
  messagePattern: string | null;
  /** Identifier embedded in source, or null if the site is not yet identified. */
  code: string | null;
  /**
   * `failure-site` for an explicit `// callsign:failure` mark (see failure-marks.ts); absent for errors, so
   * every existing output is unchanged. For a mark, `start`/`end` cover the comment and `codeStart`/`codeEnd`
   * the bare identifier inside it, not a string literal.
   */
  type?: "failure-site";
  /** Byte offsets of the error expression, e.g. `new X(...)` (for instrumentation). */
  start: number;
  end: number;
  /** For unidentified sites: whether the file's identify binding is visible (not shadowed) here. */
  identifyUsable: boolean;
  /** For identified sites: byte offsets of the code string literal (quotes included). */
  codeStart: number | null;
  codeEnd: number | null;
  /**
   * Languages other than JavaScript: the expression to wrap when it is not the source text as
   * written (Python `raise ValueError` is wrapped as `ValueError()`). Never shown or stored.
   */
  wrapText?: string;
}

/**
 * A location that looks like it raises an error, but where Callsign cannot
 * prove that the expression creates a new error object. Reported, never
 * transformed.
 */
export interface AmbiguousSite {
  file: string;
  line: number;
  column: number;
  symbol: string | null;
  /** Source text of the expression (truncated). */
  expression: string;
  reason: string;
}

export interface FileScan {
  file: string;
  source: string;
  sites: ErrorSite[];
  ambiguous: AmbiguousSite[];
  /** Every `throw` statement in the file and what became of it. */
  throws: ThrowAccount[];
  /** Local name bound to identify() from the runtime package, if imported. */
  identifyLocal: string | null;
  /** Whether a name is neither declared nor referenced anywhere in this file. */
  isNameFree: (name: string) => boolean;
  /** Info needed to insert an import. */
  importInsertAt: number;
  importInsertPrefix: string;
  importInsertSuffix: string;
  moduleKind: "esm" | "cjs" | "unknown";
  /** The file's language id from the catalog; absent for JavaScript and TypeScript. */
  language?: string;
  /**
   * Languages other than JavaScript: how `generate` wraps an error and imports the runtime, or
   * null when the language has annotations only.
   */
  instrument?: Instrument | null;
  /** Start offsets of fresh error branches requested by callers (including other files). */
  freshBranches?: number[];
}

export interface ScanProblem {
  file: string;
  message: string;
}

export interface ScanResult {
  files: FileScan[];
  problems: ScanProblem[];
  sites: ErrorSite[];
  ambiguous: AmbiguousSite[];
  /** Every `throw` statement scanned, so nothing is dropped silently. */
  throws: ThrowAccount[];
  /** Error classes and factories known across the scanned files. */
  index: ErrorIndex;
  /** Exception classes known across the scanned files in other languages. */
  foreignIndex: ForeignIndex;
  /** Populated when `scanProject(loaded, { failures: true })` is called. */
  failures?: FailureReport;
}
