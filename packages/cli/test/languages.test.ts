import { afterEach, describe, expect, it } from "vitest";
import { languageById, languageOf } from "../src/languages/catalog.js";
import { detectLanguages } from "../src/languages/detect.js";
import { lex } from "../src/languages/lexer.js";
import { identifiersIn, isIdentStart, lastSegment } from "../src/languages/text.js";
import { scanSource } from "../src/scan.js";
import { fixture, type Fixture } from "./helpers.js";

let fx: Fixture;
afterEach(() => fx?.cleanup());

const REGISTRY = ".callsign/errors.json";
const registry = () => JSON.parse(fx.read(REGISTRY));
/** Source with every code replaced, for comparing rewrites. */
const blind = (text: string) => text.replace(/\b[A-Z][A-Z0-9]{1,9}-[0-9A-F]{8}\b/g, "CODE");
const config = (include: string[], extra: object = {}) => ({ namespace: "APP", include, ...extra });

function lexed(id: string, source: string) {
  return lex(source, languageById(id)!);
}

function lSlice(source: string, s: { contentStart: number; contentEnd: number }) {
  return source.slice(s.contentStart, s.contentEnd);
}

describe("lexer", () => {
  it("never takes text in a string for a comment, or a comment for code", () => {
    const l = lexed("python", `s = "# not a comment"  # real one\nraise ValueError('# no')\n`);
    expect(l.comments.map((c) => c.value)).toEqual([" real one"]);
    expect(l.strings).toHaveLength(2);
    expect(l.mask).toHaveLength(l.source.length);
    expect(l.mask).not.toContain("not a comment");
    expect(l.mask).toContain("raise ValueError(");
  });

  it("reads nested block comments, lifetimes and characters (Rust)", () => {
    const l = lexed("rust", `/* a /* b */ c */ fn f<'a>(x: &'a str) -> char { 'x' } // end`);
    expect(l.comments.map((c) => c.value)).toEqual([" a /* b */ c ", " end"]);
    expect(l.strings.map((s) => l.source.slice(s.start, s.end))).toEqual(["'x'"]);
    const raw = lexed("rust", `let s = r#"a "quoted" // text"#; // real`);
    expect(raw.comments.map((c) => c.value)).toEqual([" real"]);
  });

  it("knows Lua long brackets, PHP attributes, C# verbatim strings, Ruby =begin and Haskell primes", () => {
    expect(lexed("lua", `--[==[ block ]==]\nlocal s = [[ -- not ]] -- line`).comments.map((c) => c.value)).toEqual([" block ", " line"]);
    expect(lexed("php", `<?php\n#[Attr]\nfunction f() {} # note`).comments.map((c) => c.value)).toEqual([" note"]);
    expect(lexed("csharp", `var p = @"C:\\dir\\"" // still string"; // real`).comments.map((c) => c.value)).toEqual([" real"]);
    expect(lexed("ruby", `=begin\nraise "no"\n=end\nx = 1 # c`).comments.map((c) => c.value)).toEqual(["\nraise \"no\"\n", " c"]);
    expect(lexed("haskell", `f x' y' = x' -- c\n{- a {- b -} -}`).comments.map((c) => c.value)).toEqual([" c", " a {- b -} "]);
  });

  it("never throws on unterminated input", () => {
    for (const id of ["python", "rust", "lua", "csharp", "ruby", "php", "sql"]) {
      const l = lexed(id, `x = "open\n/* never closed\n'`);
      expect(l.mask).toHaveLength(l.source.length);
    }
    const unterminatedRegex = lexed("ruby", `x = /can't\nraise StandardError, "boom"\n`);
    expect(unterminatedRegex.mask).toHaveLength(unterminatedRegex.source.length);
    expect(unterminatedRegex.mask).toContain(`raise StandardError,`);

    const unterminatedHeredoc = lexed("php", `<?php\n$s = <<<EOT\nDon't close`);
    expect(unterminatedHeredoc.mask).toHaveLength(unterminatedHeredoc.source.length);

    const unterminatedRubyHeredoc = lexed("ruby", `a, b = <<~FIRST, <<~SECOND\n  raise "fake"\n  Don't close`);
    expect(unterminatedRubyHeredoc.mask).toHaveLength(unterminatedRubyHeredoc.source.length);
    expect(unterminatedRubyHeredoc.mask).not.toContain(`raise`);

    const rubyHeredocAtEof = lexed("ruby", `x = <<EOF`);
    expect(rubyHeredocAtEof.mask).toHaveLength(rubyHeredocAtEof.source.length);
  });

  it("handles Ruby regex literals with apostrophes without misclassifying division", () => {
    const src = [
      `x = /can't/`,
      `y = /'/`,
      `z = / 'foo/`,
      `esc = /a\\/b'c/i`,
      `cls = /[/'a]/`,
      `raise StandardError, "boom"`,
      `# callsign:failure regex did not mask this`,
    ].join("\n") + "\n";
    const l = lexed("ruby", src);
    expect(l.mask).toHaveLength(src.length);
    expect(l.mask).toContain(`raise StandardError,`);
    expect(l.comments.map((c) => c.value)).toEqual([" callsign:failure regex did not mask this"]);
    expect(l.strings.map((s) => src.slice(s.start, s.end))).toEqual([`"boom"`]);

    const scan = scanSource("service.rb", `def run\n  x = /can't/\n  y = /'/\n  # callsign:failure regex did not mask this\n  raise StandardError, "boom"\nend\n`);
    expect(scan.sites.map((s) => [s.kind, s.message])).toEqual([
      ["annotation", "regex did not mask this"],
      ["StandardError", "boom"],
    ]);

    const divSrc = `q = a / b / c\nraise StandardError, "after division"\n`;
    const divLex = lexed("ruby", divSrc);
    expect(divLex.mask).toHaveLength(divSrc.length);
    expect(divLex.mask.split("\n")[0]).toBe("q = a / b / c");
    expect(divLex.mask).toContain(`raise StandardError,`);
  });

  it("handles Ruby heredocs (<<, <<-, <<~, quoted, multiple per line) without misreading shift/append", () => {
    const src = [
      `def load(arr, item)`,
      `  arr << item`,
      `  arr<<item`,
      `  bits = 1 << 2`,
      `  class << self; end`,
      `  class <<self; end`,
      `  out = foo() << bar`,
      `  plain = <<EOF`,
      `  EOF`,
      `  raise StandardError, "fake in unindented"`,
      `  don't panic`,
      `EOF`,
      `  dashed = <<-DASH.strip # callsign:failure opener line comment`,
      `    raise StandardError, "fake in dashed"`,
      `    # callsign:failure fake comment`,
      `    DASH`,
      `  squiggly = <<~SQL`,
      `    SELECT * FROM users WHERE note = "don't"`,
      `    SQL_NOT_END`,
      `    raise StandardError, "fake in squiggly"`,
      `  SQL`,
      `  pair = [<<'SQ', <<"DQ", <<\`CMD\`]`,
      `raise "fake in sq"`,
      `SQ`,
      `raise "fake in dq"`,
      `DQ`,
      `raise "fake in cmd"`,
      `CMD`,
      `  raise StandardError, "real after heredocs"`,
      `end`,
    ].join("\n") + "\n";

    const l = lexed("ruby", src);
    expect(l.mask).toHaveLength(src.length);
    for (let idx = 0; idx < src.length; idx++) {
      if (src[idx] === "\n" || src[idx] === "\r") expect(l.mask[idx]).toBe(src[idx]);
    }
    const maskLines = l.mask.split("\n");
    expect(maskLines[1]).toBe("  arr << item");
    expect(maskLines[2]).toBe("  arr<<item");
    expect(maskLines[3]).toBe("  bits = 1 << 2");
    expect(maskLines[4]).toBe("  class << self; end");
    expect(maskLines[5]).toBe("  class <<self; end");
    expect(maskLines[6]).toBe("  out = foo() << bar");
    expect(l.mask).not.toContain("fake in unindented");
    expect(l.mask).not.toContain("fake in dashed");
    expect(l.mask).not.toContain("fake in squiggly");
    expect(l.mask).not.toContain("fake in sq");
    expect(l.mask).not.toContain("fake in dq");
    expect(l.mask).not.toContain("fake in cmd");
    expect(l.mask).toContain("raise StandardError,");
    expect(l.comments.map((c) => c.value)).toEqual([" callsign:failure opener line comment"]);

    const scan = scanSource("service.rb", src);
    expect(scan.sites.map((s) => [s.kind, s.message])).toEqual([
      ["annotation", "opener line comment"],
      ["StandardError", "real after heredocs"],
    ]);

    const crlfSrc = `sql = <<~SQL\r\n  don't\r\n  raise "fake"\r\n  SQL\r\nraise StandardError, "real"\r\n`;
    const crlfLex = lexed("ruby", crlfSrc);
    expect(crlfLex.mask).toHaveLength(crlfSrc.length);
    for (let idx = 0; idx < crlfSrc.length; idx++) {
      if (crlfSrc[idx] === "\r" || crlfSrc[idx] === "\n") expect(crlfLex.mask[idx]).toBe(crlfSrc[idx]);
    }
    expect(scanSource("crlf.rb", crlfSrc).sites.map((s) => [s.kind, s.message])).toEqual([["StandardError", "real"]]);
  });

  it("handles PHP heredocs and nowdocs with apostrophes, fake throws, and indented closing markers", () => {
    const heredocSrc = [
      `<?php`,
      `$a = <<<EOT`,
      `Don't panic`,
      `'leading quote`,
      `throw new RuntimeException("fake in heredoc");`,
      `// callsign:failure fake comment`,
      `EOT_NOT_END`,
      `EOT;`,
      `$b = <<<"DOC"`,
      `    'indented heredoc`,
      `    throw new RuntimeException("fake in dq heredoc");`,
      `    DOC;`,
      `$c = <<<'NOW'`,
      `    Don't interpolate 'here`,
      `    throw new RuntimeException("fake in nowdoc");`,
      `    NOW;`,
      `// callsign:failure heredoc did not mask this`,
      `throw new RuntimeException("boom");`,
    ].join("\n") + "\n";
    const l = lexed("php", heredocSrc);
    expect(l.mask).toHaveLength(heredocSrc.length);
    expect(l.mask).not.toContain("fake in heredoc");
    expect(l.mask).not.toContain("fake in dq heredoc");
    expect(l.mask).not.toContain("fake in nowdoc");
    expect(l.mask).toContain(`throw new RuntimeException(`);
    expect(l.comments.map((c) => c.value)).toEqual([" callsign:failure heredoc did not mask this"]);

    const scan = scanSource("service.php", heredocSrc);
    expect(scan.sites.map((s) => [s.kind, s.message])).toEqual([
      ["annotation", "heredoc did not mask this"],
      ["RuntimeException", "boom"],
    ]);
  });

  it("blocks identifier-preceded quotes while preserving prefixed strings, Lua f[[...]], and multiline quotes", () => {
    const lua = lexed("lua", `local x = f[[ -- not a comment ]]\n-- real comment\n`);
    expect(lua.strings.map((s) => lua.source.slice(s.start, s.end))).toEqual([`[[ -- not a comment ]]`]);
    expect(lua.comments.map((c) => c.value)).toEqual([" real comment"]);

    const py = lexed("python", `a = r"raw"\nb = f'fmt'\n`);
    expect(py.strings.map((s) => py.source.slice(s.start, s.end))).toEqual([`r"raw"`, `f'fmt'`]);

    const rbMulti = lexed("ruby", `s = 'line 1\nraise StandardError, "masked"\nline 3'\nraise ArgumentError, "real"\n`);
    expect(rbMulti.mask).not.toContain(`StandardError`);
    expect(rbMulti.mask).toContain(`ArgumentError`);

    const phpMulti = lexed("php", `<?php\n$s = 'line 1\nthrow new RuntimeException("masked");\nline 3';\nthrow new InvalidArgumentException("real");\n`);
    expect(phpMulti.mask).not.toContain(`RuntimeException`);
    expect(phpMulti.mask).toContain(`InvalidArgumentException`);
  });

  it("handles prefixed strings, triple-quote precedence, and identifier-adjacent prefixes/quotes", () => {
    const src = [
      `a = r"raw # not comment"`,
      `b = f'fmt {x}'`,
      `c = rf"""triple "inner" # still string"""`,
      `d = BR'''single triple'''`,
      `e = u"uni"`,
      `f = t"tmpl"`,
      `# real comment`,
      `g = foo_r"not prefixed"`,
    ].join("\n");
    const l = lexed("python", src);
    expect(l.comments.map((c) => c.value)).toEqual([" real comment"]);
    expect(l.strings.map((s) => [s.prefix, s.open, l.source.slice(s.contentStart, s.contentEnd)])).toEqual([
      ["r", '"', "raw # not comment"],
      ["f", "'", "fmt {x}"],
      ["rf", '"""', 'triple "inner" # still string'],
      ["BR", "'''", "single triple"],
      ["u", '"', "uni"],
      ["t", '"', "tmpl"],
    ]);
    for (const s of l.strings) expect(l.stringAt(s.start)).toBe(s);
    expect(l.mask).toHaveLength(src.length);
    expect(l.mask).toContain(`g = foo_r"not prefixed"`);

    const hs = lexed("haskell", `f x' = it's -- comment`);
    expect(hs.comments.map((c) => c.value)).toEqual([" comment"]);
    expect(hs.strings).toEqual([]);
    expect(hs.mask).toContain("f x' = it's");
  });

  it("handles Rust raw hashes, byte strings, lifetimes, and surrogate-pair char literals", () => {
    const src = `let a = r"plain";\nlet b = r#"has "quotes" // not comment"#;\nlet c = br##"has "# inside"##;\nlet d = b"bytes";\nlet e = '😀';\nfn f<'a>(x: &'a str) {} // real`;
    const l = lexed("rust", src);
    expect(l.comments.map((c) => c.value)).toEqual([" real"]);
    expect(l.strings.map((s) => [s.prefix, s.open, l.source.slice(s.contentStart, s.contentEnd)])).toEqual([
      ["r", '"', "plain"],
      ["r", '#"', 'has "quotes" // not comment'],
      ["br", '##"', 'has "# inside'],
      ["b", '"', "bytes"],
      ["", "'", "😀"],
    ]);
    expect(l.mask).toHaveLength(src.length);
    expect(l.mask).toContain("fn f<'a>(x: &'a str) {}");
  });

  it("handles Lua long brackets, PHP #[ attributes, and $# shell guards", () => {
    const lua = lexed("lua", `--[==[ block\ncomment ]==]\nlocal a = [[ -- not comment ]]\nlocal b = [=[ [[nested]] ]=]\n-- tail`);
    expect(lua.comments.map((c) => c.value)).toEqual([" block\ncomment ", " tail"]);
    expect(lua.strings.map((s) => [s.open, lSlice(lua.source, s)])).toEqual([
      ["[[", " -- not comment "],
      ["[=[", " [[nested]] "],
    ]);

    const php = lexed("php", `<?php\n#[Route("/a")]\n#[AllowDynamicProperties]\n$x = 1; # comment\n// slash`);
    expect(php.comments.map((c) => c.value)).toEqual([" comment", " slash"]);
    expect(php.mask).toContain("#[Route(");

    const sh = lexed("shell", `if [ $# -gt 0 ]; then\n  echo "$# args" # real comment\nfi\n`);
    expect(sh.comments.map((c) => c.value)).toEqual([" real comment"]);
    expect(sh.mask).toContain("if [ $# -gt 0 ]; then");
  });

  it("preserves CRLF line endings, exact mask lengths, and comment loc offsets", () => {
    const src = `x = 1 # first\r\n/* block\r\nline2 */\r\ny = "a\r\nb"\r\nz = 2\r\n`;
    const l = lexed("php", src);
    expect(l.mask).toHaveLength(src.length);
    for (let i = 0; i < src.length; i++) {
      if (src[i] === "\r" || src[i] === "\n") expect(l.mask[i]).toBe(src[i]);
    }
    expect(l.comments.map((c) => [c.value, c.loc])).toEqual([
      [" first", { start: { line: 1, column: 6 }, end: { line: 1, column: 13 } }],
      [" block\r\nline2 ", { start: { line: 2, column: 0 }, end: { line: 3, column: 8 } }],
    ]);
    expect(l.strings).toHaveLength(1);
    expect(l.stringAt(l.strings[0]!.start)).toBe(l.strings[0]);
  });

  it("handles nested block comments, empty files, unterminated raw/long strings, and non-ASCII custom specs", () => {
    const nested = lexed("kotlin", `/* outer /* mid /* inner */ still */ done */ val x = 1`);
    expect(nested.comments.map((c) => c.value)).toEqual([" outer /* mid /* inner */ still */ done "]);
    expect(nested.mask.trim()).toBe("val x = 1");

    const empty = lexed("python", "");
    expect(empty.mask).toBe("");
    expect(empty.comments).toEqual([]);
    expect(empty.strings).toEqual([]);
    expect(empty.stringAt(0)).toBeUndefined();

    const untermRaw = lexed("rust", `let s = r##"never closes`);
    expect(untermRaw.mask).toHaveLength(`let s = r##"never closes`.length);
    expect(untermRaw.strings).toHaveLength(1);

    const untermLua = lexed("lua", `--[=[ unclosed block`);
    expect(untermLua.mask).toHaveLength(`--[=[ unclosed block`.length);
    expect(untermLua.comments).toHaveLength(1);

    const custom = lex(`§ line comment\n«block» λ"prefixed" „quoted“ code`, {
      id: "custom",
      name: "Custom",
      extensions: [".cst"],
      line: ["§"],
      block: [{ open: "«", close: "»" }],
      strings: [
        { open: '"', prefixes: "λ" },
        { open: "„", close: "“" },
      ],
    });
    expect(custom.comments.map((c) => c.value)).toEqual([" line comment", "block"]);
    expect(custom.strings.map((s) => [s.prefix, s.open, custom.source.slice(s.contentStart, s.contentEnd)])).toEqual([
      ["λ", '"', "prefixed"],
      ["", "„", "quoted"],
    ]);
    expect(custom.mask).toHaveLength(custom.source.length);
    expect(custom.mask).toContain("code");
  });

  it("maps extensions to languages, and leaves JavaScript and unknown files to Babel", () => {
    expect(languageOf("a/b.py")?.id).toBe("python");
    expect(languageOf("Main.KT")?.id).toBe("kotlin");
    expect(languageOf("x.rs")?.id).toBe("rust");
    expect(languageOf("x.ts")).toBeNull();
    expect(languageOf("x.whatever")).toBeNull();
  });
});

describe("annotations in any language", () => {
  const SAMPLES: Record<string, [string, string, string]> = {
    "src/sync.rs": ["rust", `impl Store {\n    pub fn sync(&self) -> Result<(), Error> {\n        // callsign:failure Store sync failed\n        Ok(())\n    }\n}\n`, "Store.sync"],
    "db/sync.sql": ["sql", `CREATE FUNCTION f() AS $$\n-- callsign:failure Nightly sync could not lock the table\nSELECT 1;\n$$;\n`, ""],
    "src/Sync.hs": ["haskell", `sync :: IO ()\nsync = do\n  {- callsign:failure Sync gave up -}\n  pure ()\n`, ""],
    "game/sync.lua": ["lua", `local function sync()\n  -- callsign:failure Save could not be written\nend\n`, ""],
    "bin/deploy.sh": ["shell", `deploy() {\n  # callsign:failure Deploy could not reach the host\n  exit 1\n}\n`, "deploy"],
    "lib/sync.ex": ["elixir", `def sync do\n  # callsign:failure Sync failed\nend\n`, ""],
    "Sources/Sync.swift": ["swift", `struct Store {\n  func sync() throws {\n    /* callsign:failure Sync failed */\n  }\n}\n`, "Store.sync"],
    "src/sync.cpp": ["cpp", `void Store::sync() {\n  // callsign:failure Sync failed\n}\n`, "sync"],
  };

  it("registers callsign:failure marks written in each language's comments", async () => {
    fx = fixture(Object.fromEntries(Object.entries(SAMPLES).map(([f, [, src]]) => [f, src])), config(["**/*.{rs,sql,hs,lua,sh,ex,swift,cpp}"]));
    const gen = await fx.cli("generate", "--json");
    expect(gen.code).toBe(0);
    expect(gen.json.assigned).toHaveLength(Object.keys(SAMPLES).length);
    for (const [file, [lang, , symbol]] of Object.entries(SAMPLES)) {
      const text = fx.read(file);
      const code = /callsign:failure (APP-[0-9A-F]{8})/.exec(text)?.[1];
      expect(code, `${lang}: ${text}`).toBeDefined();
      expect(registry().errors[code!]).toMatchObject({ status: "active", type: "failure-site", file, kind: "annotation" });
      if (symbol) expect(registry().errors[code!].symbol).toBe(symbol);
    }
    expect((await fx.cli("check")).code).toBe(0);
    const again = await fx.cli("generate", "--json");
    expect(again.json.assigned).toEqual([]);
    expect(again.json.registry.changed).toBe(false);
  });

  it("ignores the marker inside a string, and retires a removed mark", async () => {
    fx = fixture({ "src/a.rs": `fn f() {\n    let s = "// callsign:failure not a mark";\n    // callsign:failure Real one\n}\n` }, config(["**/*.rs"]));
    const gen = await fx.cli("generate", "--json");
    expect(gen.json.assigned).toHaveLength(1);
    expect(fx.read("src/a.rs")).toContain(`"// callsign:failure not a mark"`);
    const code = gen.json.assigned[0].code;
    fx.write("src/a.rs", `fn f() {}\n`);
    await fx.cli("generate");
    expect(registry().errors[code].status).toBe("retired");
  });

  it("refuses nothing and rewrites no code in an annotations-only language", async () => {
    fx = fixture({ "src/a.rs": `fn f() -> Result<(), E> {\n    Err(E::new("boom"))\n}\n` }, config(["**/*.rs"]));
    const gen = await fx.cli("generate", "--json");
    expect(gen.json.assigned).toEqual([]);
    expect(fx.read("src/a.rs")).toBe(`fn f() -> Result<(), E> {\n    Err(E::new("boom"))\n}\n`);
  });
});

describe("Python", () => {
  const ORDERS = `"""Orders."""
import os
from app.errors import NotFound


class Orders:
    async def load(self, order_id):
        if not order_id:
            raise ValueError("order id is required")
        if order_id == "x":
            raise NotFound(f"Order {order_id} not found") from None
        # callsign-ignore: control flow
        raise KeyError("ignored")


def charge(amount):
    try:
        pay(amount)
    except Exception as e:
        raise
    if amount < 0:
        raise NotFound
    if amount > 10:
        raise e
    note = "raise ValueError('in a string')"  # raise TypeError("in a comment")
    raise make_error(amount)
`;
  const ERRORS = `class AppError(Exception):\n    pass\n\n\nclass NotFound(AppError):\n    pass\n\n\nclass Error:\n    pass\n`;

  it("finds, classifies, wraps and imports", async () => {
    fx = fixture({ "app/orders.py": ORDERS, "app/errors.py": ERRORS }, config(["app/**/*.py"]));
    const gen = await fx.cli("generate", "--json");
    expect(gen.code).toBe(0);
    expect(gen.json.assigned.map((s: any) => [s.line, s.kind, s.symbol, s.message, s.messagePattern])).toEqual([
      [9, "ValueError", "Orders.load", "order id is required", null],
      [11, "NotFound", "Orders.load", null, "Order ${…} not found"],
      [22, "NotFound", "charge", null, null],
    ]);
    expect(gen.json.ambiguous.map((a: any) => [a.line, a.expression])).toEqual([[26, "make_error(amount)"]]);
    expect(gen.json.throwSummary).toMatchObject({ total: 7, unregistered: 3, ambiguous: 1, skipped: 3, skippedBy: { rethrow: 2, ignored: 1 } });
    expect(blind(fx.read("app/orders.py"))).toBe(
      ORDERS.replace("from app.errors import NotFound\n", "from app.errors import NotFound\nfrom callsign import identify\n")
        .replace(`raise ValueError("order id is required")`, `raise identify(ValueError("order id is required"), "CODE")`)
        .replace(`raise NotFound(f"Order {order_id} not found") from None`, `raise identify(NotFound(f"Order {order_id} not found"), "CODE") from None`)
        .replace("        raise NotFound\n", `        raise identify(NotFound(), "CODE")\n`),
    );
    expect((await fx.cli("check")).code).toBe(0);
    expect((await fx.cli("generate", "--json")).json.assigned).toEqual([]);
  });

  it("only treats real exception classes as provably fresh, and accepts configured ones", async () => {
    const src = `from requests import HTTPError\nfrom app.errors import Error\n\n\ndef f():\n    raise HTTPError("down")\n\n\ndef g():\n    raise Error()\n`;
    fx = fixture({ "app/a.py": src, "app/errors.py": ERRORS }, config(["app/**/*.py"]));
    let gen = await fx.cli("generate", "--json");
    expect(gen.json.assigned).toEqual([]);
    expect(gen.json.ambiguous.map((a: any) => a.reason)).toEqual([
      expect.stringContaining("`HTTPError` is not a known exception class"),
      expect.stringContaining("`Error` is not a known exception class"),
    ]);
    fx.write("callsign.config.json", JSON.stringify(config(["app/**/*.py"], { errorClasses: { python: ["HTTPError"] } })));
    gen = await fx.cli("generate", "--json");
    expect(gen.json.assigned.map((s: any) => s.kind)).toEqual(["HTTPError"]);
  });

  it("places the import after a docstring, keeps an existing import, and avoids a taken name", async () => {
    fx = fixture(
      {
        "a.py": `"""Docs."""\n\ndef f():\n    raise ValueError("a")\n`,
        "b.py": `import callsign\n\ndef f():\n    raise ValueError("b")\n`,
        "c.py": `def identify(x):\n    return x\n\ndef f():\n    raise ValueError("c")\n`,
        "d.py": `#!/usr/bin/env python\n# -*- coding: utf-8 -*-\ndef f():\n    raise ValueError("d")\n`,
      },
      config(["*.py"]),
    );
    await fx.cli("generate");
    expect(blind(fx.read("a.py"))).toBe(`"""Docs."""\nfrom callsign import identify\n\ndef f():\n    raise identify(ValueError("a"), "CODE")\n`);
    expect(blind(fx.read("b.py"))).toBe(`import callsign\n\ndef f():\n    raise callsign.identify(ValueError("b"), "CODE")\n`);
    expect(blind(fx.read("c.py"))).toBe(`from callsign import identify as callsign_identify\ndef identify(x):\n    return x\n\ndef f():\n    raise callsign_identify(ValueError("c"), "CODE")\n`);
    expect(blind(fx.read("d.py"))).toBe(`#!/usr/bin/env python\n# -*- coding: utf-8 -*-\nfrom callsign import identify\ndef f():\n    raise identify(ValueError("d"), "CODE")\n`);
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("keeps a code through a move, finds a copy, and inspects it", async () => {
    fx = fixture({ "app/a.py": `def f():\n    raise ValueError("boom")\n` }, config(["app/**/*.py"]));
    const code = (await fx.cli("generate", "--json")).json.assigned[0].code;
    const moved = `from callsign import identify\n\n\nclass Svc:\n    def run(self):\n        raise identify(ValueError("boom"), "${code}")\n`;
    fx.remove("app/a.py");
    fx.write("app/b.py", moved);
    await fx.cli("generate");
    expect(registry().errors[code]).toMatchObject({ status: "active", file: "app/b.py", symbol: "Svc.run" });
    const inspect = await fx.cli("inspect", code, "--json");
    expect(inspect.json).toMatchObject({ code, source: { file: "app/b.py", line: 6, symbol: "Svc.run" }, sourceVerified: true });
    fx.write("app/c.py", moved);
    const check = await fx.cli("check", "--json");
    expect(check.json.issues.map((i: any) => i.type)).toContain("duplicate-identifier");
  });
});

describe("Go", () => {
  const SRC = `package orders

import (
	"errors"
	"fmt"
)

var ErrClosed = errors.New("closed")

type NotFoundError struct{ ID int }

func (e *NotFoundError) Error() string { return "not found" }

func (s *Store) Load(id int) (string, error) {
	if id == 0 {
		return "", errors.New("id is required")
	}
	if id < 0 {
		return "", fmt.Errorf("order %d: %w", id, ErrClosed)
	}
	if id > 100 {
		return "", &NotFoundError{ID: id}
	}
	return "ok", nil
}

func Must(id int) {
	if id < 0 {
		panic("negative")
	}
	panic(fmt.Errorf("plain 100%% sure"))
}
`;

  it("wraps errors where they are returned or panicked, and groups the import", async () => {
    fx = fixture({ "orders/orders.go": SRC }, config(["**/*.go"]));
    const gen = await fx.cli("generate", "--json");
    expect(gen.json.assigned.map((s: any) => [s.kind, s.symbol, s.message, s.messagePattern])).toEqual([
      ["errors.New", "Store.Load", "id is required", null],
      ["fmt.Errorf", "Store.Load", null, "order ${…}: ${…}"],
      ["fmt.Errorf", "Must", "plain 100% sure", null],
    ]);
    expect(gen.json.ambiguous.map((a: any) => a.reason)).toEqual([expect.stringContaining("`NotFoundError` is a typed error")]);
    const out = blind(fx.read("orders/orders.go"));
    expect(out).toContain(`import (\n\t"errors"\n\t"fmt"\n\n\t"github.com/EvanGribar/Callsign/runtimes/go/callsign"\n)`);
    expect(out).toContain(`var ErrClosed = errors.New("closed")`);
    expect(out).toContain(`return "", callsign.Identify(errors.New("id is required"), "CODE")`);
    expect(out).toContain(`panic("negative")`);
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("uses the runtime's existing name and adds a single import when there is no block", async () => {
    fx = fixture(
      {
        "a.go": `package a\n\nimport cs "github.com/EvanGribar/Callsign/runtimes/go/callsign"\nimport "errors"\n\nvar _ = cs.CodeAttribute\n\nfunc f() error { return errors.New("a") }\n`,
        "b.go": `package b\n\nimport "errors"\n\nfunc f() error { return errors.New("b") }\n`,
        "c.go": `package c\n\nfunc f() { panic(cockroach.New("c")) }\n`,
      },
      config(["*.go"]),
    );
    await fx.cli("generate");
    expect(blind(fx.read("a.go"))).toContain(`return cs.Identify(errors.New("a"), "CODE")`);
    expect(blind(fx.read("a.go")).match(/import/g)).toHaveLength(2);
    expect(blind(fx.read("b.go"))).toBe(`package b\n\nimport "errors"\nimport "github.com/EvanGribar/Callsign/runtimes/go/callsign"\n\nfunc f() error { return callsign.Identify(errors.New("b"), "CODE") }\n`);
    expect(fx.read("c.go")).toBe(`package c\n\nfunc f() { panic(cockroach.New("c")) }\n`);
  });
});

describe("Java, Kotlin, C# and PHP", () => {
  it("Java: every throw new is fresh; method calls are ambiguous; rethrows are skipped", async () => {
    const src = `package com.example;\n\nimport java.util.List;\n\npublic class Orders {\n  @Override\n  public String load(int id) throws Exception {\n    if (id == 1) throw new IllegalArgumentException("id must be positive");\n    if (id == 2) throw new OrderNotFound(String.valueOf(id));\n    if (id == 3) throw Errors.notFound(id);\n    try { run(); } catch (RuntimeException e) { throw e; }\n    Runnable r = () -> { throw new IllegalStateException("in lambda"); };\n    throw new java.io.IOException("io") {\n    };\n  }\n}\n`;
    fx = fixture({ "src/Orders.java": src }, config(["**/*.java"]));
    const gen = await fx.cli("generate", "--json");
    expect(gen.json.assigned.map((s: any) => [s.kind, s.symbol, s.message])).toEqual([
      ["IllegalArgumentException", "Orders.load", "id must be positive"],
      ["OrderNotFound", "Orders.load", null],
      ["IllegalStateException", "Orders.load", "in lambda"],
      ["IOException", "Orders.load", "io"],
    ]);
    expect(gen.json.ambiguous.map((a: any) => a.expression)).toEqual(["Errors.notFound(id)"]);
    const out = blind(fx.read("src/Orders.java"));
    expect(out).toContain(`import java.util.List;\nimport io.github.evangribar.callsign.Callsign;\n`);
    expect(out).toContain(`throw Callsign.identify(new IllegalArgumentException("id must be positive"), "CODE");`);
    expect(out).toContain(`throw e;`);
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("Java: uses the fully qualified name when Callsign is already taken", async () => {
    fx = fixture({ "A.java": `class A {\n  Callsign c;\n  void f() { throw new RuntimeException("x"); }\n}\n` }, config(["*.java"]));
    await fx.cli("generate");
    expect(blind(fx.read("A.java"))).toBe(`class A {\n  Callsign c;\n  void f() { throw io.github.evangribar.callsign.Callsign.identify(new RuntimeException("x"), "CODE"); }\n}\n`);
  });

  it("Kotlin: constructor calls of known exception classes, newline-ended throws", async () => {
    const src = `package example\n\nclass OrderNotFound(id: Int) : RuntimeException("order \${id}")\n\nobject Closed : IllegalStateException("closed")\n\nclass Orders {\n    fun load(id: Int): String {\n        if (id == 1) throw IllegalArgumentException("id must be positive")\n        if (id == 2) throw OrderNotFound(id)\n        if (id == 3) throw Closed\n        if (id == 4) throw Unknown("x")\n        val e = build(id) ?: throw IllegalStateException(\n            "order $id missing"\n        )\n        return e\n    }\n}\n`;
    fx = fixture({ "src/Orders.kt": src }, config(["**/*.kt"]));
    const gen = await fx.cli("generate", "--json");
    expect(gen.json.assigned.map((s: any) => [s.kind, s.symbol, s.message, s.messagePattern])).toEqual([
      ["IllegalArgumentException", "Orders.load", "id must be positive", null],
      ["OrderNotFound", "Orders.load", null, null],
      ["IllegalStateException", "Orders.load", null, "order ${…} missing"],
    ]);
    expect(gen.json.ambiguous.map((a: any) => a.expression)).toEqual([`Unknown("x")`]);
    const out = blind(fx.read("src/Orders.kt"));
    expect(out).toContain(`package example\n\nimport io.github.evangribar.callsign.Callsign\n\nclass OrderNotFound`);
    expect(out).toContain(`throw Callsign.identify(OrderNotFound(id), "CODE")`);
    expect(out).toContain(`if (id == 3) throw Closed\n`);
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("Kotlin: places fallback import after leading @file: annotations", async () => {
    const single = `@file:Suppress("UNUSED_PARAMETER")\n\nfun greet(name: String) {\n    throw IllegalArgumentException("bad")\n}\n`;
    const multiple = `// license\n@file:JvmName("Helpers")\n\n// suppress unused\n@file:Suppress("UNUSED_PARAMETER")\n\nfun helper(x: Int) {\n    throw IllegalArgumentException("bad")\n}\n`;
    const multiline = `@file:Suppress(\n    "UNUSED_PARAMETER",\n    "NOTHING_TO_INLINE",\n)\n@file:[\n    JvmName("Multi")\n    JvmMultifileClass\n]\n\nfun multi(x: Int) {\n    throw IllegalArgumentException("bad")\n}\n`;
    const withDoc = `@file:Suppress("UNUSED_PARAMETER")\n/** Greets someone. */\nfun documented(name: String) {\n    throw IllegalArgumentException("bad")\n}\n`;
    const crlf = `@file:Suppress("UNUSED_PARAMETER")\r\n\r\nfun win(name: String) {\r\n    throw IllegalArgumentException("bad")\r\n}\r\n`;
    fx = fixture(
      {
        "src/Single.kt": single,
        "src/Multiple.kt": multiple,
        "src/Multiline.kt": multiline,
        "src/WithDoc.kt": withDoc,
        "src/Crlf.kt": crlf,
      },
      config(["**/*.kt"]),
    );
    const gen = await fx.cli("generate", "--json");
    expect(gen.code).toBe(0);
    expect(gen.json.assigned).toHaveLength(5);
    expect(blind(fx.read("src/Single.kt"))).toBe(
      `@file:Suppress("UNUSED_PARAMETER")\n\nimport io.github.evangribar.callsign.Callsign\n\nfun greet(name: String) {\n    throw Callsign.identify(IllegalArgumentException("bad"), "CODE")\n}\n`,
    );
    expect(blind(fx.read("src/Multiple.kt"))).toBe(
      `// license\n@file:JvmName("Helpers")\n\n// suppress unused\n@file:Suppress("UNUSED_PARAMETER")\n\nimport io.github.evangribar.callsign.Callsign\n\nfun helper(x: Int) {\n    throw Callsign.identify(IllegalArgumentException("bad"), "CODE")\n}\n`,
    );
    expect(blind(fx.read("src/Multiline.kt"))).toBe(
      `@file:Suppress(\n    "UNUSED_PARAMETER",\n    "NOTHING_TO_INLINE",\n)\n@file:[\n    JvmName("Multi")\n    JvmMultifileClass\n]\n\nimport io.github.evangribar.callsign.Callsign\n\nfun multi(x: Int) {\n    throw Callsign.identify(IllegalArgumentException("bad"), "CODE")\n}\n`,
    );
    expect(blind(fx.read("src/WithDoc.kt"))).toBe(
      `@file:Suppress("UNUSED_PARAMETER")\n\nimport io.github.evangribar.callsign.Callsign\n/** Greets someone. */\nfun documented(name: String) {\n    throw Callsign.identify(IllegalArgumentException("bad"), "CODE")\n}\n`,
    );
    expect(blind(fx.read("src/Crlf.kt"))).toBe(
      `@file:Suppress("UNUSED_PARAMETER")\r\n\r\nimport io.github.evangribar.callsign.Callsign\r\n\r\nfun win(name: String) {\r\n    throw Callsign.identify(IllegalArgumentException("bad"), "CODE")\r\n}\r\n`,
    );
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("C#: throw statements and expressions, using placement, rethrow", async () => {
    const src = `using System;\nusing System.Linq;\n\nnamespace Shop;\n\npublic class Orders\n{\n    public Orders(string id) : base()\n    {\n        Id = id ?? throw new ArgumentNullException(nameof(id));\n    }\n\n    public string Load(int id)\n    {\n        try { Run(); } catch (Exception) { throw; }\n        if (id == 1) throw new InvalidOperationException($"order {id} closed");\n        throw new OrderNotFoundException(@"C:\\orders\\" + id) { HelpLink = "x" };\n    }\n}\n`;
    fx = fixture({ "src/Orders.cs": src }, config(["**/*.cs"]));
    const gen = await fx.cli("generate", "--json");
    expect(gen.json.assigned.map((s: any) => [s.kind, s.symbol, s.message, s.messagePattern])).toEqual([
      ["ArgumentNullException", "Orders.Orders", null, null],
      ["InvalidOperationException", "Orders.Load", null, "order ${…} closed"],
      ["OrderNotFoundException", "Orders.Load", null, null],
    ]);
    const out = blind(fx.read("src/Orders.cs"));
    expect(out).toContain(`using System.Linq;\nusing CallsignRuntime;\n`);
    expect(out).toContain(`Id = id ?? throw Callsign.Identify(new ArgumentNullException(nameof(id)), "CODE");`);
    expect(out).toContain(`throw Callsign.Identify(new OrderNotFoundException(@"C:\\orders\\" + id) { HelpLink = "x" }, "CODE");`);
    expect(out).toContain(`catch (Exception) { throw; }`);
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("C#: places using directives outside #if preprocessor blocks", async () => {
    const afterTop = `using System;\n#if DEBUG\nusing System.Diagnostics;\n#endif\n\npublic class AfterTop\n{\n    public void Run() { throw new InvalidOperationException("bad"); }\n}\n`;
    const onlyConditional = `// license\n#if DEBUG\nusing System.Diagnostics;\n#endif\n\npublic class OnlyConditional\n{\n    public void Run() { throw new InvalidOperationException("bad"); }\n}\n`;
    const nested = `using System;\n#if NET8_0_OR_GREATER\n#if DEBUG\nusing System.Diagnostics;\n#endif\nusing System.Runtime.CompilerServices;\n#else\nusing System.Text;\n#endif\n\npublic class Nested\n{\n    public void Run() { throw new InvalidOperationException("bad"); }\n}\n`;
    const conditionalCallsign = `using System;\n#if DEBUG\nusing CallsignRuntime;\n#endif\n\npublic class ConditionalCallsign\n{\n    public void Run() { throw new InvalidOperationException("bad"); }\n}\n`;
    const regionAndUnmatchedEndif = `#endif\n#region Imports\nusing System;\n#endregion\n#if DEBUG\nusing System.Diagnostics;\n#endif\n\npublic class RegionCase\n{\n    public void Run() { throw new InvalidOperationException("bad"); }\n}\n`;
    const crlfConditional = `using System;\r\n#if DEBUG\r\nusing System.Diagnostics;\r\n#endif\r\n\r\npublic class CrlfCase\r\n{\r\n    public void Run() { throw new InvalidOperationException("bad"); }\r\n}\r\n`;
    fx = fixture(
      {
        "src/AfterTop.cs": afterTop,
        "src/OnlyConditional.cs": onlyConditional,
        "src/Nested.cs": nested,
        "src/ConditionalCallsign.cs": conditionalCallsign,
        "src/RegionCase.cs": regionAndUnmatchedEndif,
        "src/CrlfCase.cs": crlfConditional,
      },
      config(["**/*.cs"]),
    );
    const gen = await fx.cli("generate", "--json");
    expect(gen.code).toBe(0);
    expect(gen.json.assigned).toHaveLength(6);
    expect(blind(fx.read("src/AfterTop.cs"))).toBe(
      `using System;\nusing CallsignRuntime;\n#if DEBUG\nusing System.Diagnostics;\n#endif\n\npublic class AfterTop\n{\n    public void Run() { throw Callsign.Identify(new InvalidOperationException("bad"), "CODE"); }\n}\n`,
    );
    expect(blind(fx.read("src/OnlyConditional.cs"))).toBe(
      `// license\nusing CallsignRuntime;\n\n#if DEBUG\nusing System.Diagnostics;\n#endif\n\npublic class OnlyConditional\n{\n    public void Run() { throw Callsign.Identify(new InvalidOperationException("bad"), "CODE"); }\n}\n`,
    );
    expect(blind(fx.read("src/Nested.cs"))).toBe(
      `using System;\nusing CallsignRuntime;\n#if NET8_0_OR_GREATER\n#if DEBUG\nusing System.Diagnostics;\n#endif\nusing System.Runtime.CompilerServices;\n#else\nusing System.Text;\n#endif\n\npublic class Nested\n{\n    public void Run() { throw Callsign.Identify(new InvalidOperationException("bad"), "CODE"); }\n}\n`,
    );
    expect(blind(fx.read("src/ConditionalCallsign.cs"))).toBe(
      `using System;\nusing CallsignRuntime;\n#if DEBUG\nusing CallsignRuntime;\n#endif\n\npublic class ConditionalCallsign\n{\n    public void Run() { throw Callsign.Identify(new InvalidOperationException("bad"), "CODE"); }\n}\n`,
    );
    expect(blind(fx.read("src/RegionCase.cs"))).toBe(
      `#endif\n#region Imports\nusing System;\nusing CallsignRuntime;\n#endregion\n#if DEBUG\nusing System.Diagnostics;\n#endif\n\npublic class RegionCase\n{\n    public void Run() { throw Callsign.Identify(new InvalidOperationException("bad"), "CODE"); }\n}\n`,
    );
    expect(blind(fx.read("src/CrlfCase.cs"))).toBe(
      `using System;\r\nusing CallsignRuntime;\r\n#if DEBUG\r\nusing System.Diagnostics;\r\n#endif\r\n\r\npublic class CrlfCase\r\n{\r\n    public void Run() { throw Callsign.Identify(new InvalidOperationException("bad"), "CODE"); }\r\n}\r\n`,
    );
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("PHP: fully qualified identify, no import, attributes are not comments", async () => {
    const src = `<?php\nnamespace App;\n\n#[Route('/orders')]\nclass Orders\n{\n    public function load(int $id): string\n    {\n        if ($id === 1) throw new \\InvalidArgumentException('id must be positive');\n        if ($id === 2) throw new OrderNotFound("order {$id} missing");\n        throw $this->error;\n    }\n}\n`;
    fx = fixture({ "src/Orders.php": src }, config(["**/*.php"]));
    const gen = await fx.cli("generate", "--json");
    expect(gen.json.assigned.map((s: any) => [s.kind, s.symbol, s.message, s.messagePattern])).toEqual([
      ["InvalidArgumentException", "Orders.load", "id must be positive", null],
      ["OrderNotFound", "Orders.load", null, "order ${…} missing"],
    ]);
    const out = blind(fx.read("src/Orders.php"));
    expect(out).toContain(`throw \\Callsign\\identify(new \\InvalidArgumentException('id must be positive'), 'CODE');`);
    expect(out.startsWith(`<?php\nnamespace App;\n\n#[Route('/orders')]`)).toBe(true);
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("C#: stops at ternary colons and classifies brace-only object-initializer throws", async () => {
    const src = `using System;

namespace Shop;

public class Orders
{
    public int Load(bool bad, bool alt)
    {
        var a = bad ? throw new ArgumentException("bad") : 42;
        var b = bad ? throw new CustomException<int?> { StatusCode = 404 } : 42;
        if (bad) throw new CustomException { StatusCode = 404 };
        if (alt)
            throw new CustomException
            {
                StatusCode = 500
            };
        if (bad && alt) throw new CustomException { StatusCode = 404 }.WithDetail();
        if (!bad) throw new InvalidOperationException("x").WithDetail();
        if (!alt) throw global::System.Errors.Make();
        var c = bad ? throw alt ? new ArgumentException("a") : new InvalidOperationException("b") : 42;
        throw new Foo;
    }
}
`;
    fx = fixture({ "src/Orders.cs": src }, config(["**/*.cs"]));
    const gen = await fx.cli("generate", "--json");
    expect(gen.code).toBe(0);
    expect(gen.json.assigned.map((s: any) => [s.line, s.kind, s.symbol, s.message])).toEqual([
      [9, "ArgumentException", "Orders.Load", "bad"],
      [10, "CustomException", "Orders.Load", null],
      [11, "CustomException", "Orders.Load", null],
      [13, "CustomException", "Orders.Load", null],
    ]);
    expect(gen.json.ambiguous.map((a: any) => [a.line, a.expression])).toEqual([
      [17, "new CustomException { StatusCode = 404 }.WithDetail()"],
      [18, 'new InvalidOperationException("x").WithDetail()'],
      [19, "global::System.Errors.Make()"],
      [20, 'alt ? new ArgumentException("a") : new InvalidOperationException("b")'],
    ]);
    expect(gen.json.throwSummary).toMatchObject({ skipped: 1, skippedBy: { other: 1 } });
    const out = blind(fx.read("src/Orders.cs"));
    expect(out).toContain(`var a = bad ? throw Callsign.Identify(new ArgumentException("bad"), "CODE") : 42;`);
    expect(out).toContain(`var b = bad ? throw Callsign.Identify(new CustomException<int?> { StatusCode = 404 }, "CODE") : 42;`);
    expect(out).toContain(`if (bad) throw Callsign.Identify(new CustomException { StatusCode = 404 }, "CODE");`);
    expect(out).toContain(`throw Callsign.Identify(new CustomException\n            {\n                StatusCode = 500\n            }, "CODE");`);
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("PHP: stops at ternary colons while preserving :: scope resolution and nested ternaries", async () => {
    const src = `<?php
namespace App;

class Orders
{
    public function load(bool $bad, bool $alt): int
    {
        $a = $bad ? throw new \\InvalidArgumentException('bad') : 42;
        $b = $bad ? throw new OrderNotFound : 42;
        if ($bad) throw Errors::make();
        $c = $bad ? throw $alt ? new \\RuntimeException('a') : new \\LogicException('b') : 42;
        if ($alt) throw (new \\RuntimeException('x'))->withDetail();
        return $a + $b + $c;
    }
}
`;
    fx = fixture({ "src/Orders.php": src }, config(["**/*.php"]));
    const gen = await fx.cli("generate", "--json");
    expect(gen.code).toBe(0);
    expect(gen.json.assigned.map((s: any) => [s.line, s.kind, s.symbol, s.message])).toEqual([
      [8, "InvalidArgumentException", "Orders.load", "bad"],
      [9, "OrderNotFound", "Orders.load", null],
    ]);
    expect(gen.json.ambiguous.map((a: any) => [a.line, a.expression])).toEqual([
      [10, "Errors::make()"],
      [11, "$alt ? new \\RuntimeException('a') : new \\LogicException('b')"],
      [12, "(new \\RuntimeException('x'))->withDetail()"],
    ]);
    const out = blind(fx.read("src/Orders.php"));
    expect(out).toContain(`$a = $bad ? throw \\Callsign\\identify(new \\InvalidArgumentException('bad'), 'CODE') : 42;`);
    expect(out).toContain(`$b = $bad ? throw \\Callsign\\identify(new OrderNotFound, 'CODE') : 42;`);
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("PHP: callsign generate instruments throws after heredocs/nowdocs and ignores fake throws inside them", async () => {
    const src = [
      `<?php`,
      `class Reports`,
      `{`,
      `    public function build(): string`,
      `    {`,
      `        $html = <<<HTML`,
      `            <p>Don't touch</p>`,
      `            throw new RuntimeException("fake html");`,
      `        HTML;`,
      `        $sql = <<<'SQL'`,
      `            SELECT 'it'`,
      `            throw new InvalidArgumentException("fake sql");`,
      `        SQL;`,
      `        throw new RuntimeException("real after php heredoc");`,
      `    }`,
      `}`,
    ].join("\n") + "\n";
    fx = fixture({ "src/Reports.php": src }, config(["**/*.php"]));
    const gen = await fx.cli("generate", "--json");
    expect(gen.code).toBe(0);
    expect(gen.json.assigned.map((s: any) => [s.kind, s.symbol, s.message])).toEqual([
      ["RuntimeException", "Reports.build", "real after php heredoc"],
    ]);
    const out = blind(fx.read("src/Reports.php"));
    expect(out).toContain(`throw new RuntimeException("fake html");`);
    expect(out).toContain(`throw new InvalidArgumentException("fake sql");`);
    expect(out).toContain(`throw \\Callsign\\identify(new RuntimeException("real after php heredoc"), 'CODE');`);
    expect((await fx.cli("check")).code).toBe(0);
  });
});

describe("Ruby", () => {
  it("rewrites every raise form to the exception Ruby would have raised", async () => {
    const src = `# frozen_string_literal: true\n\nrequire "json"\n\nclass OrderNotFound < StandardError; end\nNotPaid = Class.new(StandardError)\n\nmodule Shop\n  class Orders\n    def load(id)\n      raise ArgumentError, "id must be positive" if id == 1\n      raise OrderNotFound.new("order #{id}") unless id\n      raise "store closed" if id == 3\n      raise NotPaid if id == 4\n      raise(OrderNotFound, "x", caller) if id == 5\n      raise build_error(id) if id == 6\n      raise Unknown, "u" if id == 7\n      raise\n    rescue KeyError => e\n      raise e\n    end\n  end\nend\n`;
    fx = fixture({ "lib/orders.rb": src }, config(["**/*.rb"]));
    const gen = await fx.cli("generate", "--json");
    expect(gen.json.assigned.map((s: any) => [s.kind, s.symbol, s.message, s.messagePattern])).toEqual([
      ["ArgumentError", "Orders.load", "id must be positive", null],
      ["OrderNotFound", "Orders.load", null, "order ${…}"],
      ["RuntimeError", "Orders.load", "store closed", null],
      ["NotPaid", "Orders.load", null, null],
    ]);
    expect(gen.json.ambiguous.map((a: any) => a.reason)).toEqual([
      expect.stringContaining("backtrace"),
      "the method may return an existing exception",
      expect.stringContaining("`Unknown` is not a known exception class"),
    ]);
    const out = blind(fx.read("lib/orders.rb"));
    expect(out).toContain(`require "json"\nrequire "callsign"\n`);
    expect(out).toContain(`raise Callsign.identify(ArgumentError.new("id must be positive"), "CODE") if id == 1`);
    expect(out).toContain(`raise Callsign.identify(OrderNotFound.new("order #{id}"), "CODE") unless id`);
    expect(out).toContain(`raise Callsign.identify(RuntimeError.new("store closed"), "CODE") if id == 3`);
    expect(out).toContain(`raise Callsign.identify(NotPaid.new, "CODE") if id == 4`);
    expect(out).toContain(`      raise\n    rescue KeyError => e\n      raise e\n`);
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("places require after leading comments, handles missing EOF newline, and skips existing require", async () => {
    fx = fixture(
      {
        "lib/comments.rb": `# frozen_string_literal: true\n# license\n\ndef fail_now\n  raise "boom"\nend\n`,
        "lib/no_eof_nl.rb": `def fail_now\n  raise "boom"\nend\nrequire "json"`,
        "lib/existing.rb": `require "callsign"\nrequire "json"\n\ndef fail_now\n  raise "boom"\nend\n`,
      },
      config(["**/*.rb"]),
    );
    await fx.cli("generate");
    expect(blind(fx.read("lib/comments.rb"))).toBe(
      `# frozen_string_literal: true\n# license\n\nrequire "callsign"\n\ndef fail_now\n  raise Callsign.identify(RuntimeError.new("boom"), "CODE")\nend\n`,
    );
    expect(blind(fx.read("lib/no_eof_nl.rb"))).toBe(
      `def fail_now\n  raise Callsign.identify(RuntimeError.new("boom"), "CODE")\nend\nrequire "json"\nrequire "callsign"\n`,
    );
    expect(blind(fx.read("lib/existing.rb"))).toBe(
      `require "callsign"\nrequire "json"\n\ndef fail_now\n  raise Callsign.identify(RuntimeError.new("boom"), "CODE")\nend\n`,
    );
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("callsign generate instruments raises after Ruby regexes and heredocs without rewriting fake raises in heredocs", async () => {
    const src = [
      `class Queries`,
      `  def run(input)`,
      `    return if input =~ /don't\\/match[/'a]/i`,
      `    ratio = 10 / 2 / 5`,
      `    sql = <<~SQL.strip`,
      `      SELECT * FROM orders WHERE note = "don't"`,
      `      raise StandardError, "fake inside heredoc"`,
      `    SQL`,
      `    raise StandardError, "real after regex and heredoc"`,
      `  end`,
      `end`,
    ].join("\n") + "\n";
    fx = fixture({ "lib/queries.rb": src }, config(["**/*.rb"]));
    const gen = await fx.cli("generate", "--json");
    expect(gen.code).toBe(0);
    expect(gen.json.assigned.map((s: any) => [s.kind, s.symbol, s.message])).toEqual([
      ["StandardError", "Queries.run", "real after regex and heredoc"],
    ]);
    const out = blind(fx.read("lib/queries.rb"));
    expect(out).toContain(`      raise StandardError, "fake inside heredoc"\n`);
    expect(out).toContain(`    raise Callsign.identify(StandardError.new("real after regex and heredoc"), "CODE")\n`);
    expect((await fx.cli("check")).code).toBe(0);
  });
});

describe("one project, many languages", () => {
  it("gives JavaScript, Python and Go errors codes in one registry and one namespace", async () => {
    fx = fixture(
      {
        "web/api.ts": `export function f() {\n  throw new Error("web");\n}\n`,
        "svc/app.py": `def f():\n    raise RuntimeError("svc")\n`,
        "worker/main.go": `package main\n\nimport "errors"\n\nfunc f() error { return errors.New("worker") }\n`,
      },
      config(["web/**/*.ts", "svc/**/*.py", "worker/**/*.go"]),
    );
    const gen = await fx.cli("generate", "--json");
    expect(gen.json.assigned.map((s: any) => [s.file, s.message])).toEqual([
      ["svc/app.py", "svc"],
      ["web/api.ts", "web"],
      ["worker/main.go", "worker"],
    ]);
    expect(Object.values(registry().errors).map((e: any) => e.file).sort()).toEqual(["svc/app.py", "web/api.ts", "worker/main.go"]);
    const check = await fx.cli("check", "--json");
    expect(check.code).toBe(0);
    expect(check.json.summary.identified).toBe(3);
  });

  it("scanSource reads one file in any language", () => {
    const scan = scanSource("x.py", `def f():\n    raise ValueError("x")\n`);
    expect(scan.language).toBe("python");
    expect(scan.sites.map((s) => s.kind)).toEqual(["ValueError"]);
  });
});

describe("init", () => {
  it("covers a Python project with Python globs and Python test excludes", async () => {
    fx = fixture({ "pyproject.toml": "[project]\nname='x'\n", "app/a.py": `def f():\n    raise ValueError("x")\n`, "tests/test_a.py": "" }, null);
    const r = await fx.cli("init", "--json");
    expect(r.json.languages).toEqual([expect.objectContaining({ id: "python", included: true, support: "native", files: 2 })]);
    const cfg = JSON.parse(fx.read("callsign.config.json"));
    expect(cfg.include).toEqual(["**/*.{py,pyw}"]);
    expect(cfg.exclude).toEqual(expect.arrayContaining(["**/tests/**", "**/test_*.py"]));
    expect(r.json.summary.unidentified).toBe(1);
  });

  it("keeps a JavaScript project's config as before, and leaves a stray Python script out", async () => {
    fx = fixture({ "package.json": "{}", "src/a.ts": "export const a = 1;\n", "src/b.ts": "", "scripts/build.py": "print(1)\n" }, null);
    const r = await fx.cli("init", "--json");
    const cfg = JSON.parse(fx.read("callsign.config.json"));
    expect(cfg).toEqual({
      $schema: "https://raw.githubusercontent.com/EvanGribar/Callsign/main/spec/schemas/config.schema.json",
      namespace: "APP",
      include: ["**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
      exclude: ["**/*.test.*", "**/*.spec.*"],
      registry: ".callsign/errors.json",
    });
    expect(r.json.languages.find((l: any) => l.id === "python")).toMatchObject({ included: false, reason: expect.stringContaining("pyproject.toml") });
  });

  it("covers a Rust project with annotations", async () => {
    fx = fixture({ "Cargo.toml": "", "src/main.rs": "fn main() {}\n" }, null);
    const r = await fx.cli("init");
    expect(r.out).toContain("✓ Rust: 1 file, callsign:failure marks");
    expect(JSON.parse(fx.read("callsign.config.json")).include).toEqual(["**/*.rs"]);
  });
});

describe("edge cases and cross-command integration", () => {
  it("handles CRLF files cleanly in Go, Python and Kotlin without stray CR or broken continuations", async () => {
    const goSingle = `package orders\r\n\r\nimport "errors"\r\n\r\nfunc f() error { return errors.New("a") }\r\n`;
    const goNoImp = `package orders\r\n\r\nfunc f() {}\r\n`;
    const pyCont = `from os import path, \\\r\n    sep\r\n\r\ndef f():\r\n    raise ValueError("py")\r\n`;
    const ktBases = `package ex\r\n\r\nclass BaseErr(m: String) : RuntimeException(m)\r\nclass SubErr(m: String) : BaseErr(m)\r\n`;
    const ktThrow = `package ex\r\n\r\nval k = Orders::class\r\nclass Orders {\r\n    fun load() {\r\n        throw SubErr("kt")\r\n    }\r\n}\r\n`;
    fx = fixture(
      { "a.go": goSingle, "b.go": goNoImp, "app/a.py": pyCont, "kt/Errors.kt": ktBases, "kt/Orders.kt": ktThrow },
      config(["**/*.{go,py,kt}"]),
    );
    const gen = await fx.cli("generate", "--json");
    expect(gen.code).toBe(0);
    expect(gen.json.assigned.map((s: any) => [s.file, s.kind, s.symbol])).toEqual([
      ["a.go", "errors.New", "f"],
      ["app/a.py", "ValueError", "f"],
      ["kt/Orders.kt", "SubErr", "Orders.load"],
    ]);
    expect(fx.read("a.go")).not.toContain("\r\r\n");
    expect(fx.read("app/a.py")).toContain(`from os import path, \\\r\n    sep\r\nfrom callsign import identify\r\n`);
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("handles C# default parameters and @$ interpolated verbatim strings, plus escaped quotes", async () => {
    const src = `using System;\n\nnamespace Shop;\n\npublic class Orders\n{\n    public string Load(int id = 0)\n    {\n        if (id == 1) throw new ArgumentException(@$"order {id} ""bad""");\n        throw new InvalidOperationException(@"plain ""ok""");\n    }\n}\n`;
    fx = fixture({ "Orders.cs": src }, config(["*.cs"]));
    const gen = await fx.cli("generate", "--json");
    expect(gen.code).toBe(0);
    expect(gen.json.assigned.map((s: any) => [s.kind, s.symbol, s.message, s.messagePattern])).toEqual([
      ["ArgumentException", "Orders.Load", null, 'order ${…} ""bad""'],
      ["InvalidOperationException", "Orders.Load", 'plain "ok"', null],
    ]);
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("preserves messagePattern on inspect for cross-file custom exceptions", async () => {
    fx = fixture(
      {
        "app/errors.py": `class AppError(Exception):\n    pass\n\nclass OrderNotFound(AppError):\n    pass\n`,
        "app/orders.py": `from app.errors import OrderNotFound\n\ndef load(id):\n    raise OrderNotFound(f"order {id} missing")\n`,
      },
      config(["app/**/*.py"]),
    );
    const code = (await fx.cli("generate", "--json")).json.assigned[0].code;
    const inspected = (await fx.cli("inspect", code, "--json")).json;
    expect(inspected).toMatchObject({ code, kind: "OrderNotFound", message: null, messagePattern: "order ${…} missing", sourceVerified: true });
  });

  it("treats escaped Ruby #{x} as static text and only matches real Unicode letters as identifiers", async () => {
    fx = fixture({ "a.rb": `def f\n  raise "\\#{x}"\nend\n` }, config(["*.rb"]));
    const gen = await fx.cli("generate", "--json");
    expect(gen.json.assigned[0]).toMatchObject({ kind: "RuntimeError", message: "#{x}", messagePattern: null });
    const ids = identifiersIn(lexed("python", `café — × ÷ "ignored" bar_1 42`).mask);
    expect([...ids].sort()).toEqual(["bar_1", "café"]);
    expect(isIdentStart("—")).toBe(false);
    expect(lastSegment("pkg.CaféError")).toBe("CaféError");
  });

  it("lets doctor and setup pass on non-JavaScript projects instead of demanding @callsign/runtime", async () => {
    fx = fixture({ "pyproject.toml": "[project]\nname='x'\n", "app/a.py": `def f():\n    raise ValueError("x")\n` }, null);
    const setupRes = await fx.cli("setup", "--allow-unverified-runtime", "--json");
    expect(setupRes.code).toBe(0);
    expect(setupRes.json.ok).toBe(true);
    const doc = await fx.cli("doctor", "--json");
    expect(doc.code).toBe(0);
    expect(doc.json.ok).toBe(true);
    const byId = Object.fromEntries(doc.json.checks.map((c: any) => [c.id, c]));
    expect(byId.cli.status).toBe("skip");
    expect(byId.runtime.status).toBe("warn");
    expect(byId.runtime.fix.docs).toMatch(/\/docs\/languages\.md$/);

    fx.cleanup();
    fx = fixture({ "Cargo.toml": "", "src/main.rs": `fn main() {\n    // callsign:failure Sync failed\n}\n` }, null);
    await fx.cli("setup", "--json");
    const rustDoc = await fx.cli("doctor", "--json");
    expect(rustDoc.code).toBe(0);
    expect(rustDoc.json.checks.find((c: any) => c.id === "runtime").status).toBe("skip");
  });

  it("reads Kotlin supertypes cleanly with adjacent annotated classes and adversarial @0 inputs", async () => {
    const padding = "00 @".repeat(200) + " @0".repeat(200);
    fx = fixture(
      {
        "Errs.kt": [
          "class MyErr(msg: String) : Exception(msg)",
          `@Suppress("UNUSED")`,
          "private class OtherErr(msg: String) : MyErr(msg)",
          "fun fail() { throw OtherErr(\"bad\") }",
        ].join("\n"),
        "Adversarial.kt": `class C : ${padding}\n\nclass Plain(msg: String) : Exception(msg)\n`,
      },
      config(["*.kt"]),
    );
    const start = Date.now();
    const res = await fx.cli("scan", "--json");
    expect(Date.now() - start).toBeLessThan(2000);
    expect(res.json.sites).toHaveLength(1);
    expect(res.json.sites[0].kind).toBe("OtherErr");
  });
});

describe("Python and Go simplified setup and doctor", () => {
  it("setup derives namespaces from pyproject.toml and go.mod, sets runner, and skips packageManager", async () => {
    fx = fixture(
      {
        "pyproject.toml": '[project]\nname = "billing-api"\ndependencies = ["callsign-runtime"]\n',
        "app/orders.py": 'def load():\n    raise ValueError("missing")\n',
        ".callsign/cli/callsign.js": 'import "./node_modules/@callsign/cli/dist/bin.js";\n',
        ".callsign/cli/package.json": JSON.stringify({ dependencies: { "@callsign/cli": "x" } }),
        ".callsign/cli/node_modules/@callsign/cli/package.json": JSON.stringify({ version: "0.6.0" }),
        ".github/keep": "",
      },
      null,
    );
    const py = await fx.cli("setup", "--json");
    expect(py.code).toBe(0);
    expect(py.json).toMatchObject({ ok: true, namespace: "BILLINGAPI", packageManager: null, runner: "node .callsign/cli/callsign.js" });
    expect(fx.read("AGENTS.md")).toContain("node .callsign/cli/callsign.js inspect");
    const pyDoc = (await fx.cli("doctor", "--json")).json;
    const pyById = Object.fromEntries(pyDoc.checks.map((c: any) => [c.id, c]));
    expect(pyById.cli).toMatchObject({ status: "pass", details: ["@callsign/cli 0.6.0 (.callsign/cli)"] });
    expect(pyById.runtime).toMatchObject({ status: "pass" });
    expect(pyById.ci.status).toBe("pass");
    expect(pyById.agents.status).toBe("pass");

    fx.cleanup();
    fx = fixture(
      {
        "go.mod": 'module github.com/acme/checkout-svc/v2\n\ngo 1.21\n\nrequire github.com/EvanGribar/Callsign/runtimes/go/callsign v0.6.0\n',
        "orders/orders.go": 'package orders\n\nimport "errors"\n\nfunc Load() error {\n\treturn errors.New("bad")\n}\n',
      },
      null,
    );
    const goSetup = await fx.cli("setup", "--json");
    expect(goSetup.code).toBe(0);
    expect(goSetup.json).toMatchObject({ ok: true, namespace: "CHECKOUTSV", packageManager: null, runner: "callsign" });
    expect(fx.read("AGENTS.md")).toContain("callsign inspect");
    const goDoc = (await fx.cli("doctor", "--json")).json;
    expect(goDoc.checks.find((c: any) => c.id === "runtime").status).toBe("pass");
  });

  it("doctor recognizes venv, vendored Python runtime, missing Go module, and polyglot projects", async () => {
    fx = fixture(
      {
        "pyproject.toml": '[project]\nname = "svc"\n',
        "app/orders.py": 'def load():\n    raise ValueError("missing")\n',
        ".venv/Lib/site-packages/callsign/__init__.py": "# runtime\n",
      },
      null,
    );
    await fx.cli("init");
    await fx.cli("generate");
    let doc = (await fx.cli("doctor", "--json")).json;
    expect(doc.checks.find((c: any) => c.id === "runtime").status).toBe("pass");
    // .venv and .callsign/cli are never scanned even if include matches *.py / *.js.
    const scan = (await fx.cli("scan", "--json")).json;
    expect(scan.filesAnalyzed).toBe(1);

    fx.cleanup();
    fx = fixture(
      {
        "go.mod": "module example.com/orders\n\ngo 1.21\n",
        "orders.go": 'package orders\n\nimport "errors"\n\nfunc Load() error {\n\treturn errors.New("bad")\n}\n',
      },
      null,
    );
    await fx.cli("init");
    await fx.cli("generate");
    doc = (await fx.cli("doctor", "--json")).json;
    const goRt = doc.checks.find((c: any) => c.id === "runtime");
    expect(goRt.status).toBe("warn");
    expect(goRt.fix.instructions).toContain("go get github.com/EvanGribar/Callsign/runtimes/go/callsign@v");

    fx.cleanup();
    fx = fixture(
      {
        "package.json": JSON.stringify({ name: "poly", dependencies: { "@callsign/runtime": "x" }, devDependencies: { "@callsign/cli": "x" } }),
        "node_modules/@callsign/cli/package.json": JSON.stringify({ version: (await import("../src/cli.js")).VERSION }),
        "node_modules/@callsign/runtime/package.json": JSON.stringify({ version: (await import("../src/cli.js")).VERSION }),
        "web/a.ts": 'export function f() {\n  throw new Error("x");\n}\n',
        "svc/b.py": 'def g():\n    raise ValueError("y")\n',
      },
      { namespace: "POLY", include: ["web/**/*.ts", "svc/**/*.py"] },
    );
    await fx.cli("generate");
    doc = (await fx.cli("doctor", "--json")).json;
    const polyRt = doc.checks.find((c: any) => c.id === "runtime");
    expect(polyRt.status).toBe("warn");
    expect(polyRt.fix.instructions).toContain("callsign_runtime-");
    fx.write("requirements.txt", "callsign-runtime\n");
    doc = (await fx.cli("doctor", "--json")).json;
    expect(doc.checks.find((c: any) => c.id === "runtime").status).toBe("pass");
  });
});

describe("detectLanguages", () => {
  it("detects annotation-only languages from their manifests", async () => {
    const cases: [string, string, string][] = [
      ["Cargo.toml", "rust", "**/*.rs"],
      ["Package.swift", "swift", "**/*.swift"],
      ["build.sbt", "scala", "**/*.{scala,sc}"],
      ["mix.exs", "elixir", "**/*.{ex,exs}"],
      ["pubspec.yaml", "dart", "**/*.dart"],
    ];
    for (const [manifest, id, includeGlob] of cases) {
      fx?.cleanup();
      fx = fixture({ [manifest]: "# manifest\n" }, null);
      const langs = detectLanguages(fx.root);
      expect(langs.map((l) => [l.id, l.included]), manifest).toEqual([[id, true]]);
      const init = await fx.cli("init", "--json");
      expect(init.code, manifest).toBe(0);
      expect(init.json.languages.map((l: any) => l.id)).toEqual([id]);
      expect(JSON.parse(fx.read("callsign.config.json")).include).toEqual([includeGlob]);
    }
  });

  it("keeps detecting native languages from their manifests and source files", () => {
    const cases: [string, string, string][] = [
      ["package.json", "src/a.ts", "javascript"],
      ["pyproject.toml", "app.py", "python"],
      ["go.mod", "main.go", "go"],
      ["pom.xml", "src/Main.java", "java"],
      ["build.gradle.kts", "src/Main.kt", "kotlin"],
      ["App.csproj", "Program.cs", "csharp"],
      ["composer.json", "index.php", "php"],
      ["Gemfile", "app.rb", "ruby"],
    ];
    for (const [manifest, source, id] of cases) {
      fx?.cleanup();
      fx = fixture({ [manifest]: "", [source]: "" }, null);
      const langs = detectLanguages(fx.root);
      expect(langs.map((l) => [l.id, l.included]), manifest).toEqual([[id, true]]);
    }
  });

  it("includes an annotation-only language with a manifest beside a native language, but not a stray file", () => {
    fx?.cleanup();
    fx = fixture({ "package.json": "{}", "src/a.ts": "export const a = 1;\n", "src/b.rs": "fn f() {}\n" }, null);
    expect(detectLanguages(fx.root).find((l) => l.id === "rust")).toMatchObject({ included: false });

    fx.write("Cargo.toml", "[package]\nname = \"x\"\n");
    expect(detectLanguages(fx.root).find((l) => l.id === "rust")).toMatchObject({ included: true });
  });

  it("keeps the JavaScript default beside an annotation manifest when package.json has no source files", async () => {
    fx?.cleanup();
    fx = fixture({ "package.json": "{}", "Cargo.toml": "[package]\nname = \"x\"\n" }, null);
    const langs = detectLanguages(fx.root);
    expect(langs.find((l) => l.id === "javascript")).toMatchObject({ files: 0, included: true });
    expect(langs.find((l) => l.id === "rust")).toMatchObject({ files: 0, included: true });
    const init = await fx.cli("init", "--json");
    expect(init.code).toBe(0);
    const config = JSON.parse(fx.read("callsign.config.json"));
    expect(config.include).toContain("**/*.rs");
    expect(config.include).toHaveLength(2);
  });

  it("excludes .d.ts, .d.mts, and .d.cts from file counts while keeping .ts, .mts, and .cts", () => {
    fx = fixture(
      {
        "package.json": JSON.stringify({ name: "pkg" }),
        "src/types.d.ts": "export const A: string;\n",
        "src/types.d.mts": "export const B: string;\n",
        "src/types.d.cts": "export const C: string;\n",
        "src/index.ts": "export const a = 1;\n",
        "src/index.mts": "export const b = 2;\n",
        "src/utils.cts": "export const c = 3;\n",
      },
      null,
    );
    const langs = detectLanguages(fx.root);
    expect(langs).toHaveLength(1);
    expect(langs[0]).toMatchObject({ id: "javascript", files: 3, included: true });

    fx.cleanup();
    fx = fixture(
      {
        "src/types.d.ts": "export const A: string;\n",
        "src/types.d.mts": "export const B: string;\n",
        "src/types.d.cts": "export const C: string;\n",
      },
      null,
    );
    expect(detectLanguages(fx.root)).toEqual([]);
  });
});
