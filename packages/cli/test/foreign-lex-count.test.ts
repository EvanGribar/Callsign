import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { languageOf } from "../src/languages/catalog.js";
import * as realLexer from "../src/languages/lexer.js";
import * as realText from "../src/languages/text.js";
import { fixture } from "./helpers.js";

describe("foreign scan lex() and identifiersIn() call counts", () => {
  it("lexes each foreign file once in scanProject() and skips Pass 1 lexing for declaration-free languages", async () => {
    const fx = fixture({
      "callsign.config.json": JSON.stringify({
        namespace: "APP",
        include: ["src/**/*"],
      }),
      "src/errors.py": [
        "class DomainError(Exception):",
        "    pass",
      ].join("\n"),
      "src/app.py": [
        "def run():",
        '    raise DomainError("boom")',
      ].join("\n"),
      "src/err.go": [
        "package app",
        'import "errors"',
        "func run() error {",
        '    return errors.New("boom")',
        "}",
      ].join("\n"),
      "src/App.java": [
        "package app;",
        "public class App {",
        '    void run() { throw new IllegalStateException("boom"); }',
        "}",
      ].join("\n"),
      "src/Errors.kt": [
        "class CustomKtError(msg: String) : RuntimeException(msg)",
      ].join("\n"),
      "src/App.kt": [
        "fun run() {",
        '    throw CustomKtError("boom")',
        "}",
      ].join("\n"),
      "src/App.cs": [
        "using System;",
        "class App {",
        '    void Run() { throw new InvalidOperationException("boom"); }',
        "}",
      ].join("\n"),
      "src/app.php": [
        "<?php",
        "function run() {",
        '    throw new RuntimeException("boom");',
        "}",
      ].join("\n"),
      "src/errors.rb": [
        "class CustomRbError < StandardError",
        "end",
      ].join("\n"),
      "src/app.rb": [
        "def run",
        '  raise CustomRbError, "boom"',
        "end",
      ].join("\n"),
      "src/lib.rs": [
        "fn run() {",
        "    // callsign:failure rust failure mark",
        "}",
      ].join("\n"),
    });

    const lexCallsByLang = new Map<string, number>();
    try {
      vi.resetModules();
      vi.doMock("../src/languages/lexer.js", () => ({
        ...realLexer,
        lex: (source: string, lang: Parameters<typeof realLexer.lex>[1]) => {
          lexCallsByLang.set(lang.id, (lexCallsByLang.get(lang.id) ?? 0) + 1);
          return realLexer.lex(source, lang);
        },
      }));

      const { foreignFacts } = await import("../src/languages/foreign.js");
      const { scanProject } = await import("../src/scan.js");

      // Pass 1 foreignFacts() must invoke lex() zero times for Go, Java, C#, PHP, and annotation-only languages.
      for (const file of ["src/err.go", "src/App.java", "src/App.cs", "src/app.php", "src/lib.rs"]) {
        const lang = languageOf(file)!;
        const facts = foreignFacts(fx.read(file), lang);
        expect(facts.declarations).toEqual([]);
      }
      expect(lexCallsByLang.size).toBe(0);

      // Full scanProject() must invoke lex() exactly once per file across all languages.
      const loaded = loadConfig(fx.root);
      const scan = await scanProject(loaded);

      expect(scan.problems).toEqual([]);
      expect(lexCallsByLang.get("python")).toBe(2);
      expect(lexCallsByLang.get("go")).toBe(1);
      expect(lexCallsByLang.get("java")).toBe(1);
      expect(lexCallsByLang.get("kotlin")).toBe(2);
      expect(lexCallsByLang.get("csharp")).toBe(1);
      expect(lexCallsByLang.get("php")).toBe(1);
      expect(lexCallsByLang.get("ruby")).toBe(2);
      expect(lexCallsByLang.get("rust")).toBe(1);

      // Cross-file exception hierarchies in Python, Kotlin, and Ruby all resolved accurately.
      expect(scan.sites.map((s) => [s.file, s.kind]).sort()).toEqual([
        ["src/App.cs", "InvalidOperationException"],
        ["src/App.java", "IllegalStateException"],
        ["src/App.kt", "CustomKtError"],
        ["src/app.php", "RuntimeException"],
        ["src/app.py", "DomainError"],
        ["src/app.rb", "CustomRbError"],
        ["src/err.go", "errors.New"],
        ["src/lib.rs", "annotation"],
      ]);
    } finally {
      vi.doUnmock("../src/languages/lexer.js");
      vi.resetModules();
      fx.cleanup();
    }
  });

  it("bounds cached Pass 1 Lexed objects at 512 and re-lexes only overflow files", async () => {
    const fx = fixture({
      "callsign.config.json": JSON.stringify({
        namespace: "APP",
        include: ["src/**/*.py"],
      }),
      "src/a_errors.py": "class CustomErr(Exception):\n    pass\n",
    });

    let lexCount = 0;
    try {
      const fillerCount = 515;
      for (let i = 0; i < fillerCount; i++) {
        fx.write(`src/m${String(i).padStart(3, "0")}.py`, `x = ${i}\n`);
      }
      fx.write("src/z_overflow.py", 'def run():\n    raise CustomErr("overflow")\n');

      const totalFiles = fillerCount + 2; // 517 files -> 512 cached, 5 overflow re-lexed in Pass 2
      vi.resetModules();
      vi.doMock("../src/languages/lexer.js", () => ({
        ...realLexer,
        lex: (source: string, lang: Parameters<typeof realLexer.lex>[1]) => {
          lexCount++;
          return realLexer.lex(source, lang);
        },
      }));

      const { scanProject } = await import("../src/scan.js");
      const scan = await scanProject(loadConfig(fx.root));

      expect(scan.problems).toEqual([]);
      expect(lexCount).toBe(totalFiles + (totalFiles - 512));
      expect(scan.sites).toHaveLength(1);
      expect(scan.sites[0]!.file).toBe("src/z_overflow.py");
      expect(scan.sites[0]!.kind).toBe("CustomErr");
    } finally {
      vi.doUnmock("../src/languages/lexer.js");
      vi.resetModules();
      fx.cleanup();
    }
  }, 30000);

  it("lexes once per file in standalone scanSource() without an index", async () => {
    const samples: [string, string, string][] = [
      ["a.py", 'class E(Exception):\n    pass\ndef f():\n    raise E("x")\n', "E"],
      ["a.go", 'package p\nimport "errors"\nfunc f() error { return errors.New("x") }\n', "errors.New"],
      ["a.java", 'class A { void f() { throw new RuntimeException("x"); } }\n', "RuntimeException"],
      ["a.kt", 'class E(m: String) : Exception(m)\nfun f() { throw E("x") }\n', "E"],
      ["a.cs", 'class A { void F() { throw new System.Exception("x"); } }\n', "Exception"],
      ["a.php", '<?php\nfunction f() { throw new Exception("x"); }\n', "Exception"],
      ["a.rb", 'class E < StandardError; end\ndef f\n  raise E, "x"\nend\n', "E"],
    ];

    let lexCount = 0;
    try {
      vi.resetModules();
      vi.doMock("../src/languages/lexer.js", () => ({
        ...realLexer,
        lex: (source: string, lang: Parameters<typeof realLexer.lex>[1]) => {
          lexCount++;
          return realLexer.lex(source, lang);
        },
      }));

      const { scanSource } = await import("../src/scan.js");
      for (const [file, src, expectedKind] of samples) {
        const before = lexCount;
        const scan = scanSource(file, src);
        expect(lexCount - before, file).toBe(1);
        expect(scan.sites.map((s) => s.kind), file).toEqual([expectedKind]);
      }
    } finally {
      vi.doUnmock("../src/languages/lexer.js");
      vi.resetModules();
    }
  });

  it("runs identifiersIn() at most once per file during scanForeign() and lazily for PHP/Ruby", async () => {
    let identCount = 0;
    try {
      vi.resetModules();
      vi.doMock("../src/languages/text.js", () => ({
        ...realText,
        identifiersIn: (mask: string) => {
          identCount++;
          return realText.identifiersIn(mask);
        },
      }));

      const { scanForeign } = await import("../src/languages/foreign.js");

      // Languages whose detectors check for identifier collisions: at most 1 call during scanForeign + isNameFree.
      const eagerCases: [string, string, string, string][] = [
        ["a.py", 'def f():\n    raise ValueError("x")\n', "ValueError", "unused_name"],
        ["a.go", 'package p\nimport "errors"\nfunc f() error { return errors.New("x") }\n', "errors", "unused_name"],
        ["a.java", 'class A { void f() { throw new RuntimeException("x"); } }\n', "RuntimeException", "unused_name"],
        ["a.kt", 'fun f() { throw RuntimeException("x") }\n', "RuntimeException", "unused_name"],
        ["a.cs", 'class A { void F() { throw new System.Exception("x"); } }\n', "Exception", "unused_name"],
      ];
      for (const [file, src, usedName, freeName] of eagerCases) {
        const before = identCount;
        const scan = scanForeign(file, src, languageOf(file)!);
        expect(identCount - before, `${file} during scanForeign`).toBeLessThanOrEqual(1);
        expect(scan.isNameFree(usedName), `${file} usedName`).toBe(false);
        expect(scan.isNameFree(freeName), `${file} freeName`).toBe(true);
        expect(identCount - before, `${file} after isNameFree`).toBe(1);
      }

      // PHP and Ruby do not need identifiersIn() during detection: 0 calls until isNameFree is invoked.
      const lazyCases: [string, string, string, string][] = [
        ["a.php", '<?php\nfunction f() { throw new RuntimeException("x"); }\n', "RuntimeException", "unused_name"],
        ["a.rb", 'def f\n  raise RuntimeError, "x"\nend\n', "RuntimeError", "unused_name"],
      ];
      for (const [file, src, usedName, freeName] of lazyCases) {
        const before = identCount;
        const scan = scanForeign(file, src, languageOf(file)!);
        expect(identCount - before, `${file} before isNameFree`).toBe(0);
        expect(scan.isNameFree(usedName), `${file} usedName`).toBe(false);
        expect(scan.isNameFree(freeName), `${file} freeName`).toBe(true);
        expect(identCount - before, `${file} after isNameFree`).toBe(1);
      }
    } finally {
      vi.doUnmock("../src/languages/text.js");
      vi.resetModules();
    }
  });
});
