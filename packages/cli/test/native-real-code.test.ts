/**
 * Source shapes found by running Callsign on published packages (Rails, stripe, shopify_api, OkHttp,
 * Ktor and others) before 1.0. Each one used to be rewritten wrongly, skipped, or damaged by `eject`.
 */
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { lex } from "../src/languages/lexer.js";
import { languageById } from "../src/languages/catalog.js";
import { fixture, type Fixture } from "./helpers.js";

let fx: Fixture;
afterEach(() => fx?.cleanup());

const project = (file: string, source: string): Fixture => fixture({ [file]: source }, { namespace: "APP", include: ["src/**/*"] });
const withoutCodes = (text: string) => text.replace(/APP-[0-9A-F]{8}/g, "CODE");
const hasRuby = spawnSync("ruby", ["-v"]).status === 0;

async function generated(file: string, source: string): Promise<string> {
  fx = project(file, source);
  const gen = await fx.cli("generate", "--json");
  expect(gen.json.problems ?? []).toEqual([]);
  expect(gen.code).toBe(0);
  expect((await fx.cli("check")).code).toBe(0);
  const text = fx.read(file);
  if (file.endsWith(".rb") && hasRuby) expect(spawnSync("ruby", ["-c"], { input: text, encoding: "utf8" }).stderr).toBe("");
  return withoutCodes(text);
}

describe("a statement continued with a backslash", () => {
  it("keeps the backslash outside the wrap in Ruby", async () => {
    const out = await generated("src/a.rb", `def f(m)\n  raise ArgumentError, "must be a symbol" \\\n  unless m.is_a?(Symbol)\nend\n`);
    expect(out).toContain(`raise Callsign.identify(ArgumentError.new("must be a symbol"), "CODE") \\\n  unless m.is_a?(Symbol)`);
  });

  it("still joins a message continued over several lines", async () => {
    const out = await generated("src/a.rb", `def f\n  raise ArgumentError, "one " \\\n    "two"\nend\n`);
    expect(out).toContain(`Callsign.identify(ArgumentError.new("one " \\\n    "two"), "CODE")`);
  });

  it("keeps the backslash outside the wrap in Python", async () => {
    const out = await generated("src/a.py", `def f():\n    try:\n        g()\n    except KeyError as e:\n        raise ValueError("bad") \\\n            from e\n`);
    expect(out).toMatch(/raise identify\(ValueError\("bad"\), "CODE"\) \\\n {12}from e/);
  });
});

describe("a quote inside embedded code", () => {
  const cases: [string, string, string, string][] = [
    ["ruby", "src/a.rb", `def f(h)\n  raise ArgumentError, "Unsupported #{h["content-type"]}."\nend\n`, `ArgumentError.new("Unsupported #{h["content-type"]}."), "CODE")`],
    ["kotlin", "src/a.kt", 'fun f(h: Map<String, String>) {\n    throw IllegalStateException("Unsupported ${h["content-type"]}.")\n}\n', 'IllegalStateException("Unsupported ${h["content-type"]}."), "CODE")'],
    ["python", "src/a.py", `def f(h):\n    raise ValueError(f"Unsupported {h["content-type"]}.")\n`, `ValueError(f"Unsupported {h["content-type"]}."), "CODE")`],
    ["csharp", "src/a.cs", `class A {\n  void F() {\n    throw new InvalidOperationException($"Unsupported {h["content-type"]}.");\n  }\n}\n`, `InvalidOperationException($"Unsupported {h["content-type"]}."), "CODE")`],
    ["php", "src/a.php", `<?php\nfunction f($h) {\n    throw new \\RuntimeException("Unsupported {$h["content-type"]}.");\n}\n`, `RuntimeException("Unsupported {$h["content-type"]}."), 'CODE')`],
  ];
  for (const [lang, file, source, expected] of cases) {
    it(`stays part of the literal in ${lang}`, async () => {
      expect((await generated(file, source)).replaceAll(`"CODE"`, `'CODE'`)).toContain(expected.replaceAll(`"CODE"`, `'CODE'`));
    });
  }

  const strings = (lang: string, source: string) => {
    const lx = lex(source, languageById(lang)!);
    return lx.strings.map((s) => source.slice(s.start, s.end));
  };

  it("does not run past a literal whose braces are plain text or a format spec", () => {
    expect(strings("python", `a = f"{s:'>10}"; b = "it's"\n`)).toEqual([`f"{s:'>10}"`, `"it's"`]);
    expect(strings("python", `a = f"{{"; b = "x"\n`)).toEqual([`f"{{"`, `"x"`]);
    expect(strings("python", `a = "{"; b = "}"\n`)).toEqual([`"{"`, `"}"`]);
    expect(strings("ruby", `a = '#{'; b = "x"\n`)).toEqual([`'#{'`, `"x"`]);
    expect(strings("kotlin", 'val a = "\\${"; val b = "x"\n')).toEqual(['"\\${"', '"x"']);
  });

  it("follows literals nested in literals, and gives up on hostile nesting quickly", () => {
    const nested = `"a #{b("c #{d["e"]}")} f"`;
    expect(strings("ruby", `x = ${nested}\n`)).toEqual([nested]);
  });

  it("treats a brace in a nested literal as text", () => {
    const ruby = `"x #{a.tr('}', h["k"])} y"`;
    expect(strings("ruby", `a = ${ruby}\n`)).toEqual([ruby]);
    const kotlin = `"x \${a.trim('}', "z")} y"`;
    expect(strings("kotlin", `val a = ${kotlin}\n`)).toEqual([kotlin]);
    // A lone quote in a regex is not a literal that swallows what follows.
    expect(strings("ruby", `a = "#{s =~ /'/} y"\nb = 'z}'\n`)).toEqual([`"#{s =~ /'/} y"`, `'z}'`]);
  });

  it.each([
    ["ruby", `"#{`],
    ["ruby", "x = %(\n"],
    ["kotlin", '"${\''],
    ["csharp", '$"{\''],
  ])("stays fast on unclosed literals in %s: %j", (lang, unit) => {
    const start = performance.now();
    lex(unit.repeat(50_000), languageById(lang)!);
    expect(performance.now() - start).toBeLessThan(5_000);
  });
});

describe("Ruby literals that used to stop the rewrite", () => {
  it("handles a plain string with line breaks as the second argument", async () => {
    const out = await generated("src/a.rb", `def f\n  raise NoMethodError,\n    'moved to a gem. Add\n    \`gem "x"\` to your Gemfile.'\nend\n`);
    expect(out).toContain(`Gemfile.'), "CODE")`);
  });

  it("handles percent literals, and leaves the remainder operator alone", async () => {
    const out = await generated("src/a.rb", `def f(t, c)\n  raise ArgumentError, %(table "#{t}" has no columns #{c.join(', ')}.) if c.any?\n  x = 10 % (3)\n  raise "odd" if x % 2 == 1\n  raise TypeError, "bad" unless %w[a b].include?(t)\nend\n`);
    expect(out).toContain(`#{c.join(', ')}.)), "CODE") if c.any?`);
    expect(out).toContain(`x = 10 % (3)`);
    expect(out).toContain(`"CODE") if x % 2 == 1`);
    expect(out).toContain(`"CODE") unless %w[a b]`);
  });
});

describe("eject restores the file", () => {
  const files: Record<string, string> = {
    "src/kdoc.kt": `package com.acme\n\nimport java.io.IOException\n\n/**\n * Caches responses.\n */\nclass Cache {\n    fun f() {\n        throw IOException("bad")\n    }\n}\n`,
    "src/bare.kt": `package com.acme\n\n/** Versions. */\nfun f() {\n    throw IllegalStateException("bad")\n}\n`,
    "src/Doc.java": `package com.acme;\n\n/**\n * Documented.\n */\nclass Doc {\n  void f() {\n    throw new IllegalStateException("bad");\n  }\n}\n`,
    "src/head.js": `/* eslint max-len:0 */\n\n// Compiler\nfunction f() {\n  throw new Error("bad");\n}\nmodule.exports = f;\n`,
    "src/crlf.kt": `package com.acme\r\n\r\n/** Doc. */\r\nfun f() {\r\n    throw IllegalStateException("bad")\r\n}\r\n`,
  };
  it("byte for byte, with the comments after the imports", async () => {
    fx = fixture(files, { namespace: "APP", include: ["src/**/*"] });
    expect((await fx.cli("generate")).code).toBe(0);
    for (const [f, source] of Object.entries(files)) expect(fx.read(f), f).not.toBe(source);
    expect((await fx.cli("eject")).code).toBe(0);
    for (const [f, source] of Object.entries(files)) expect(fx.read(f), f).toBe(source);
  });
});
