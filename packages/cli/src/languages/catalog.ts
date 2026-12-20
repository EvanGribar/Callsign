/**
 * Every language Callsign reads, and how to read it.
 *
 * Callsign works at two levels, and every language gets at least the first:
 *
 * - **Annotations** (every language below): `callsign:failure` marks and `callsign-ignore`
 *   comments, written in the language's own comment syntax. The code lives in the comment, so no
 *   runtime library is needed and nothing about the program changes.
 * - **Native** (JavaScript and TypeScript through Babel, and the languages with a `native`
 *   detector here): Callsign also finds the places that raise errors, gives each a code by
 *   wrapping it in the language's `identify` call, and the runtime library for that language
 *   carries the code on the error object.
 *
 * The lexical rules below only need to be exact enough to tell code from comments and strings,
 * so a `#` inside a string is never taken for a comment and a `throw` inside a comment is never
 * taken for code.
 */

/** A kind of string literal. */
export interface StringRule {
  /** Opening delimiter, e.g. `"`, `'''`, `@"`, `r#"`. */
  open: string;
  /** Closing delimiter; defaults to `open`. */
  close?: string;
  /** Backslash escapes the next character. */
  escapes?: boolean;
  /** A doubled closing delimiter stands for one (`""` in C# verbatim strings, SQL, VB). */
  doubled?: boolean;
  /** Can span lines (an unterminated single-line string ends at the newline). */
  multiline?: boolean;
  /**
   * A character literal (`'a'`, `'\n'`): taken as a string only when it closes after exactly one
   * character or escape, so Rust lifetimes (`'a`) and Haskell primes (`x'`) stay code.
   */
  char?: boolean;
  /** Letters that may come right before `open` and belong to the literal (`r`, `b`, `f`, `rb`...). */
  prefixes?: string;
  /** Rust-style raw strings: `r#"..."#` with any number of `#`. */
  rawHashes?: boolean;
  /** Lua-style long brackets: `[[...]]`, `[==[...]==]`. */
  longBracket?: boolean;
  /**
   * Heredoc / nowdoc literals:
   * - `true` or `"php"`: PHP-style `<<<ID`, `<<<"ID"`, `<<<'ID'` (PHP 7.3+ indented closing markers).
   * - `"ruby"`: Ruby-style `<<ID`, `<<-ID`, `<<~ID` with unquoted, `'...'`, `"..."`, or `` `...` ``
   *   delimiters; code remaining on the opener line is lexed normally and queued bodies are masked
   *   starting on the next line.
   */
  heredoc?: boolean | "php" | "ruby";
  /** Ruby-style regex literals: `/.../` in expression positions. */
  regex?: boolean;
}

export interface BlockComment {
  open: string;
  close: string;
  /** Block comments nest (Rust, Swift, Haskell, OCaml...). */
  nested?: boolean;
  /** Only recognized at the start of a line (Ruby `=begin`, Perl `=pod`). */
  lineStart?: boolean;
}

export type NativeLanguage = "python" | "go" | "java" | "kotlin" | "csharp" | "php" | "ruby";

export interface LanguageSpec {
  id: string;
  name: string;
  extensions: string[];
  /** Line comment openers. */
  line: string[];
  block: BlockComment[];
  strings: StringRule[];
  /** A line comment opener that does not count when directly followed by one of these (PHP `#[` attributes). */
  lineNotBefore?: Record<string, string[]>;
  /** The native detector, when Callsign can find and wrap errors in this language. */
  native?: NativeLanguage;
}

const C_COMMENTS = { line: ["//"], block: [{ open: "/*", close: "*/" }] };
const C_NESTED = { line: ["//"], block: [{ open: "/*", close: "*/", nested: true }] };
const DQ: StringRule = { open: '"', escapes: true };
const SQ: StringRule = { open: "'", escapes: true };
const CHAR: StringRule = { open: "'", escapes: true, char: true };
const HASH = { line: ["#"], block: [] as BlockComment[] };

export const LANGUAGES: LanguageSpec[] = [
  // ------------------------------------------------------------ native
  {
    id: "python",
    name: "Python",
    extensions: [".py", ".pyw"],
    ...HASH,
    strings: [
      { open: '"""', escapes: true, multiline: true, prefixes: "rRbBuUfFtT" },
      { open: "'''", escapes: true, multiline: true, prefixes: "rRbBuUfFtT" },
      { ...DQ, prefixes: "rRbBuUfFtT" },
      { ...SQ, prefixes: "rRbBuUfFtT" },
    ],
    native: "python",
  },
  {
    id: "go",
    name: "Go",
    extensions: [".go"],
    ...C_COMMENTS,
    strings: [DQ, CHAR, { open: "`", multiline: true }],
    native: "go",
  },
  {
    id: "java",
    name: "Java",
    extensions: [".java"],
    ...C_COMMENTS,
    strings: [{ open: '"""', escapes: true, multiline: true }, DQ, CHAR],
    native: "java",
  },
  {
    id: "kotlin",
    name: "Kotlin",
    extensions: [".kt", ".kts"],
    ...C_NESTED,
    strings: [{ open: '"""', multiline: true }, DQ, CHAR],
    native: "kotlin",
  },
  {
    id: "csharp",
    name: "C#",
    extensions: [".cs"],
    ...C_COMMENTS,
    strings: [
      { open: '"""', multiline: true, prefixes: "$" },
      { open: '@"', close: '"', doubled: true, multiline: true, prefixes: "$" },
      { open: '@$"', close: '"', doubled: true, multiline: true },
      { ...DQ, prefixes: "$" },
      CHAR,
    ],
    native: "csharp",
  },
  {
    id: "php",
    name: "PHP",
    extensions: [".php"],
    line: ["//", "#"],
    block: [{ open: "/*", close: "*/" }],
    lineNotBefore: { "#": ["["] },
    strings: [
      { open: "<<<", heredoc: "php" },
      { ...DQ, multiline: true },
      { ...SQ, multiline: true },
    ],
    native: "php",
  },
  {
    id: "ruby",
    name: "Ruby",
    extensions: [".rb", ".rake", ".gemspec"],
    line: ["#"],
    block: [{ open: "=begin", close: "=end", lineStart: true }],
    strings: [
      { open: "<<", heredoc: "ruby" },
      { ...DQ, multiline: true },
      { ...SQ, multiline: true },
      { open: "`", escapes: true },
      { open: "/", regex: true },
    ],
    native: "ruby",
  },

  // ------------------------------------------------------------ annotations
  {
    id: "rust",
    name: "Rust",
    extensions: [".rs"],
    ...C_NESTED,
    strings: [{ ...DQ, multiline: true, prefixes: "b" }, { open: '"', rawHashes: true, prefixes: "br" }, CHAR],
  },
  {
    id: "swift",
    name: "Swift",
    extensions: [".swift"],
    ...C_NESTED,
    strings: [{ open: '"""', escapes: true, multiline: true }, DQ],
  },
  { id: "c", name: "C", extensions: [".c", ".h"], ...C_COMMENTS, strings: [DQ, CHAR] },
  {
    id: "cpp",
    name: "C++",
    extensions: [".cc", ".cpp", ".cxx", ".c++", ".hh", ".hpp", ".hxx", ".ipp"],
    ...C_COMMENTS,
    strings: [{ open: 'R"(', close: ')"', multiline: true }, DQ, CHAR],
  },
  {
    id: "objective-c",
    name: "Objective-C",
    extensions: [".m", ".mm"],
    ...C_COMMENTS,
    strings: [{ ...DQ, prefixes: "@" }, CHAR],
  },
  {
    id: "scala",
    name: "Scala",
    extensions: [".scala", ".sc"],
    ...C_NESTED,
    strings: [{ open: '"""', multiline: true, prefixes: "sfr" }, { ...DQ, prefixes: "sfr" }, CHAR],
  },
  {
    id: "groovy",
    name: "Groovy",
    extensions: [".groovy", ".gradle"],
    ...C_COMMENTS,
    strings: [{ open: '"""', escapes: true, multiline: true }, { open: "'''", escapes: true, multiline: true }, DQ, SQ],
  },
  {
    id: "dart",
    name: "Dart",
    extensions: [".dart"],
    ...C_NESTED,
    strings: [
      { open: '"""', escapes: true, multiline: true, prefixes: "r" },
      { open: "'''", escapes: true, multiline: true, prefixes: "r" },
      { ...DQ, prefixes: "r" },
      { ...SQ, prefixes: "r" },
    ],
  },
  { id: "zig", name: "Zig", extensions: [".zig"], line: ["//"], block: [], strings: [DQ, CHAR] },
  { id: "solidity", name: "Solidity", extensions: [".sol"], ...C_COMMENTS, strings: [DQ, SQ] },
  { id: "protobuf", name: "Protocol Buffers", extensions: [".proto"], ...C_COMMENTS, strings: [DQ, SQ] },
  {
    id: "fsharp",
    name: "F#",
    extensions: [".fs", ".fsi", ".fsx"],
    line: ["//"],
    block: [{ open: "(*", close: "*)", nested: true }],
    strings: [{ open: '"""', multiline: true }, { ...DQ, multiline: true, prefixes: "$@" }, CHAR],
  },
  {
    id: "ocaml",
    name: "OCaml",
    extensions: [".ml", ".mli"],
    line: [],
    block: [{ open: "(*", close: "*)", nested: true }],
    strings: [{ ...DQ, multiline: true }, CHAR],
  },
  {
    id: "pascal",
    name: "Pascal",
    extensions: [".pas", ".dpr"],
    line: ["//"],
    block: [
      { open: "{", close: "}" },
      { open: "(*", close: "*)" },
    ],
    strings: [{ open: "'", doubled: true }],
  },
  {
    id: "haskell",
    name: "Haskell",
    extensions: [".hs", ".lhs"],
    line: ["--"],
    block: [{ open: "{-", close: "-}", nested: true }],
    strings: [DQ, CHAR],
  },
  {
    id: "elm",
    name: "Elm",
    extensions: [".elm"],
    line: ["--"],
    block: [{ open: "{-", close: "-}", nested: true }],
    strings: [{ open: '"""', escapes: true, multiline: true }, DQ, CHAR],
  },
  {
    id: "purescript",
    name: "PureScript",
    extensions: [".purs"],
    line: ["--"],
    block: [{ open: "{-", close: "-}", nested: true }],
    strings: [{ open: '"""', multiline: true }, DQ, CHAR],
  },
  {
    id: "lua",
    name: "Lua",
    extensions: [".lua", ".luau"],
    line: ["--"],
    block: [],
    strings: [{ open: "[", longBracket: true }, DQ, SQ],
  },
  {
    id: "sql",
    name: "SQL",
    extensions: [".sql"],
    line: ["--"],
    block: [{ open: "/*", close: "*/" }],
    strings: [
      { open: "'", doubled: true, multiline: true },
      { open: '"', doubled: true },
    ],
  },
  {
    id: "ada",
    name: "Ada",
    extensions: [".adb", ".ads"],
    line: ["--"],
    block: [],
    strings: [{ open: '"', doubled: true }],
  },
  {
    id: "elixir",
    name: "Elixir",
    extensions: [".ex", ".exs"],
    ...HASH,
    strings: [
      { open: '"""', escapes: true, multiline: true },
      { open: "'''", escapes: true, multiline: true },
      { ...DQ, multiline: true },
      { ...SQ, multiline: true },
    ],
  },
  { id: "crystal", name: "Crystal", extensions: [".cr"], ...HASH, strings: [{ ...DQ, multiline: true }, CHAR] },
  {
    id: "nim",
    name: "Nim",
    extensions: [".nim", ".nims"],
    line: ["#"],
    block: [{ open: "#[", close: "]#", nested: true }],
    strings: [{ open: '"""', multiline: true }, { ...DQ, prefixes: "r" }, CHAR],
  },
  {
    id: "julia",
    name: "Julia",
    extensions: [".jl"],
    line: ["#"],
    block: [{ open: "#=", close: "=#", nested: true }],
    strings: [{ open: '"""', escapes: true, multiline: true }, { ...DQ, multiline: true }, CHAR],
  },
  {
    id: "r",
    name: "R",
    extensions: [".r", ".R"],
    ...HASH,
    strings: [
      { ...DQ, multiline: true },
      { ...SQ, multiline: true },
    ],
  },
  {
    id: "perl",
    name: "Perl",
    extensions: [".pl", ".pm"],
    line: ["#"],
    block: [
      { open: "=pod", close: "=cut", lineStart: true },
      { open: "=head", close: "=cut", lineStart: true },
    ],
    strings: [
      { ...DQ, multiline: true },
      { ...SQ, multiline: true },
    ],
  },
  {
    id: "raku",
    name: "Raku",
    extensions: [".raku", ".rakumod"],
    ...HASH,
    strings: [
      { ...DQ, multiline: true },
      { ...SQ, multiline: true },
    ],
  },
  {
    id: "shell",
    name: "Shell",
    extensions: [".sh", ".bash", ".zsh", ".ksh", ".fish"],
    ...HASH,
    strings: [
      { ...DQ, multiline: true },
      { open: "'", multiline: true },
    ],
  },
  {
    id: "powershell",
    name: "PowerShell",
    extensions: [".ps1", ".psm1", ".psd1"],
    line: ["#"],
    block: [{ open: "<#", close: "#>" }],
    strings: [
      { open: '@"', close: '"@', multiline: true },
      { open: "@'", close: "'@", multiline: true },
      { open: '"', multiline: true },
      { open: "'", doubled: true, multiline: true },
    ],
  },
  { id: "tcl", name: "Tcl", extensions: [".tcl"], ...HASH, strings: [{ ...DQ, multiline: true }] },
  {
    id: "coffeescript",
    name: "CoffeeScript",
    extensions: [".coffee"],
    line: ["#"],
    block: [{ open: "###", close: "###" }],
    strings: [{ open: '"""', escapes: true, multiline: true }, { open: "'''", escapes: true, multiline: true }, DQ, SQ],
  },
  {
    id: "erlang",
    name: "Erlang",
    extensions: [".erl", ".hrl"],
    line: ["%"],
    block: [],
    strings: [{ ...DQ, multiline: true }],
  },
  {
    id: "prolog",
    name: "Prolog",
    extensions: [".prolog"],
    line: ["%"],
    block: [{ open: "/*", close: "*/" }],
    strings: [DQ, { open: "'", escapes: true }],
  },
  {
    id: "clojure",
    name: "Clojure",
    extensions: [".clj", ".cljs", ".cljc", ".edn"],
    line: [";"],
    block: [],
    strings: [{ ...DQ, multiline: true }],
  },
  {
    id: "lisp",
    name: "Lisp",
    extensions: [".lisp", ".lsp", ".el"],
    line: [";"],
    block: [{ open: "#|", close: "|#", nested: true }],
    strings: [{ ...DQ, multiline: true }],
  },
  {
    id: "scheme",
    name: "Scheme",
    extensions: [".scm", ".ss", ".rkt"],
    line: [";"],
    block: [{ open: "#|", close: "|#", nested: true }],
    strings: [{ ...DQ, multiline: true }],
  },
  {
    id: "fortran",
    name: "Fortran",
    extensions: [".f90", ".f95", ".f03", ".f08"],
    line: ["!"],
    block: [],
    strings: [
      { open: '"', doubled: true },
      { open: "'", doubled: true },
    ],
  },
  {
    id: "vb",
    name: "Visual Basic",
    extensions: [".vb", ".bas", ".vbs"],
    line: ["'"],
    block: [],
    strings: [{ open: '"', doubled: true }],
  },
  {
    id: "gleam",
    name: "Gleam",
    extensions: [".gleam"],
    line: ["//"],
    block: [],
    strings: [{ ...DQ, multiline: true }],
  },
  { id: "v", name: "V", extensions: [".v"], ...C_COMMENTS, strings: [DQ, SQ] },
  { id: "odin", name: "Odin", extensions: [".odin"], ...C_NESTED, strings: [DQ, { open: "`", multiline: true }, CHAR] },
  {
    id: "hcl",
    name: "HCL / Terraform",
    extensions: [".tf", ".hcl"],
    line: ["#", "//"],
    block: [{ open: "/*", close: "*/" }],
    strings: [DQ],
  },
  {
    id: "vue",
    name: "Vue",
    extensions: [".vue"],
    line: ["//"],
    block: [
      { open: "/*", close: "*/" },
      { open: "<!--", close: "-->" },
    ],
    strings: [DQ, SQ, { open: "`", escapes: true, multiline: true }],
  },
  {
    id: "svelte",
    name: "Svelte",
    extensions: [".svelte"],
    line: ["//"],
    block: [
      { open: "/*", close: "*/" },
      { open: "<!--", close: "-->" },
    ],
    strings: [DQ, SQ, { open: "`", escapes: true, multiline: true }],
  },
  {
    id: "astro",
    name: "Astro",
    extensions: [".astro"],
    line: ["//"],
    block: [
      { open: "/*", close: "*/" },
      { open: "<!--", close: "-->" },
    ],
    strings: [DQ, SQ, { open: "`", escapes: true, multiline: true }],
  },
];

/** JavaScript and TypeScript: read by Babel, not by the lexer. */
export const JS_EXTENSIONS = [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"];

const BY_EXTENSION = new Map<string, LanguageSpec>();
for (const lang of LANGUAGES) for (const ext of lang.extensions) BY_EXTENSION.set(ext, lang);

function extensionOf(file: string): string {
  const slash = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"));
  const base = file.slice(slash + 1);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot);
}

/**
 * The language of a file, by extension, or null for JavaScript, TypeScript and anything
 * unknown (which Babel reads, as Callsign always has).
 */
export function languageOf(file: string): LanguageSpec | null {
  const ext = extensionOf(file);
  return BY_EXTENSION.get(ext) ?? BY_EXTENSION.get(ext.toLowerCase()) ?? null;
}

export function languageById(id: string): LanguageSpec | undefined {
  return LANGUAGES.find((l) => l.id === id);
}

/** `**\/*.{py,pyw}`: an include glob for a language. */
export function includeGlob(extensions: string[]): string {
  const names = [...new Set(extensions.map((e) => e.slice(1)))];
  return names.length === 1 ? `**/*.${names[0]}` : `**/*.{${names.join(",")}}`;
}
