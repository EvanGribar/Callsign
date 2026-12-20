import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EXIT } from "../src/cli.js";
import { scanSource } from "../src/scan.js";
import { fixture, type Fixture } from "./helpers.js";

let fx: Fixture;
afterEach(() => fx?.cleanup());

describe("callsign eject: round-trip across all 8 languages", () => {
  it("ejects TypeScript (ESM) cleanly with zero identify calls and zero runtime imports", async () => {
    const original = `export function pay(amount: number) {\n  if (amount <= 0) {\n    throw new Error("Invalid amount");\n  }\n  return amount;\n}\n`;
    fx = fixture(
      {
        "package.json": JSON.stringify({
          name: "ts-app",
          type: "module",
          dependencies: { "@callsign/runtime": "0.6.0" },
          devDependencies: { "@callsign/cli": "0.6.0" },
        }),
        "src/pay.ts": original,
      },
      { namespace: "APP", include: ["src/**/*.ts"] },
    );

    const gen = await fx.cli("generate", "--json");
    expect(gen.code).toBe(EXIT.ok);
    expect(fx.read("src/pay.ts")).toContain("identify(");
    expect(fx.read("src/pay.ts")).toContain("@callsign/runtime");

    const ej = await fx.cli("eject", "--json");
    expect(ej.code).toBe(EXIT.ok);
    expect(ej.json.schemaVersion).toBe(1);
    expect(ej.json.command).toBe("eject");
    expect(ej.json.ok).toBe(true);
    expect(ej.json.unwrapped).toBe(1);
    expect(ej.json.importsRemoved).toBe(1);
    expect(ej.json.uninstallCommands).toEqual(["npm uninstall @callsign/runtime @callsign/cli"]);

    const after = fx.read("src/pay.ts");
    expect(after).not.toContain("identify");
    expect(after).not.toContain("@callsign/runtime");
    expect(after.trim()).toBe(original.trim());
    const scan = scanSource("src/pay.ts", after);
    expect(scan.sites.filter((s) => s.code !== null)).toHaveLength(0);
    expect(existsSync(join(fx.root, "callsign.config.json"))).toBe(false);
    expect(existsSync(join(fx.root, ".callsign"))).toBe(false);
  });

  it("ejects JavaScript ESM and CommonJS cleanly", async () => {
    const esmOrig = `export function failEsm() {\n  throw new Error("esm boom");\n}\n`;
    const cjsOrig = `function failCjs() {\n  throw new Error("cjs boom");\n}\nmodule.exports = { failCjs };\n`;
    fx = fixture(
      {
        "src/esm.mjs": esmOrig,
        "src/cjs.cjs": cjsOrig,
      },
      { namespace: "APP", include: ["src/**/*.{mjs,cjs}"] },
    );

    expect((await fx.cli("generate")).code).toBe(EXIT.ok);
    expect(fx.read("src/esm.mjs")).toContain('import { identify } from "@callsign/runtime"');
    expect(fx.read("src/cjs.cjs")).toContain('require("@callsign/runtime")');

    const ej = await fx.cli("eject", "--json");
    expect(ej.code).toBe(EXIT.ok);
    expect(ej.json.unwrapped).toBe(2);
    expect(ej.json.importsRemoved).toBe(2);

    for (const [file, orig] of [
      ["src/esm.mjs", esmOrig],
      ["src/cjs.cjs", cjsOrig],
    ] as const) {
      const after = fx.read(file);
      expect(after).not.toContain("identify");
      expect(after).not.toContain("@callsign/runtime");
      expect(after.trim()).toBe(orig.trim());
      expect(scanSource(file, after).sites.filter((s) => s.code !== null)).toHaveLength(0);
    }
  });

  it("ejects aliased and namespace identify calls in JS/TS", async () => {
    fx = fixture(
      {
        "src/aliased.ts":
          [
            `import { identify as id } from "@callsign/runtime";`,
            `export function a() { throw id(new Error("a"), "APP-11111111"); }`,
          ].join("\n") + "\n",
        "src/ns.ts":
          [
            `import * as rt from "@callsign/runtime/next";`,
            `export function b() { throw rt.identify(new Error("b"), "APP-22222222"); }`,
          ].join("\n") + "\n",
        "src/cjs-alias.cjs":
          [
            `const { identify: cid } = require("@callsign/runtime");`,
            `const rt = require("@callsign/runtime");`,
            `function c(flag) {`,
            `  if (flag) throw cid(new Error("c1"), "APP-33333333");`,
            `  throw rt.identify(new Error("c2"), "APP-44444444");`,
            `}`,
            `module.exports = { c };`,
          ].join("\n") + "\n",
      },
      { namespace: "APP", include: ["src/**/*.{ts,cjs}"] },
    );

    const ej = await fx.cli("eject", "--json");
    expect(ej.code).toBe(EXIT.ok);
    expect(ej.json.unwrapped).toBe(4);
    expect(ej.json.importsRemoved).toBe(4);

    for (const file of ["src/aliased.ts", "src/ns.ts", "src/cjs-alias.cjs"]) {
      const after = fx.read(file);
      expect(after).not.toContain("@callsign/runtime");
      expect(after).not.toContain("APP-");
      expect(scanSource(file, after).sites.filter((s) => s.code !== null)).toHaveLength(0);
    }
  });

  it("ejects Python cleanly (including aliased and module imports)", async () => {
    const orig = `import os\n\ndef pay(amount):\n    if amount <= 0:\n        raise ValueError("invalid")\n    return os.getcwd()\n`;
    fx = fixture(
      {
        "pyproject.toml": `[project]\nname = "py-app"\ndependencies = ["callsign-runtime"]\n`,
        "src/pay.py": orig,
        "src/aliased.py": `from callsign import identify as cid\nimport callsign as cs\n\ndef f(x):\n    if x:\n        raise cid(ValueError("a"), "APP-11111111")\n    raise cs.identify(RuntimeError("b"), "APP-22222222")\n`,
      },
      { namespace: "APP", include: ["src/**/*.py"] },
    );

    expect((await fx.cli("generate")).code).toBe(EXIT.ok);
    expect(fx.read("src/pay.py")).toContain("from callsign import identify");

    const ej = await fx.cli("eject", "--json");
    expect(ej.code).toBe(EXIT.ok);
    expect(ej.json.unwrapped).toBe(3);
    expect(ej.json.importsRemoved).toBe(3);
    expect(ej.json.uninstallCommands).toContain("pip uninstall callsign-runtime");

    expect(fx.read("src/pay.py")).toBe(orig);
    expect(fx.read("src/aliased.py")).not.toContain("callsign");
    expect(fx.read("src/aliased.py")).not.toContain("APP-");
    expect(scanSource("src/pay.py", fx.read("src/pay.py")).sites.filter((s) => s.code !== null)).toHaveLength(0);
    expect(scanSource("src/aliased.py", fx.read("src/aliased.py")).sites.filter((s) => s.code !== null)).toHaveLength(
      0,
    );
  });

  it("ejects Go cleanly (both block imports and single imports)", async () => {
    const blockOrig = `package main\n\nimport (\n\t"errors"\n)\n\nfunc pay() error {\n\treturn errors.New("failed")\n}\n`;
    const singleOrig = `package main\n\nimport "fmt"\n\nfunc check(id int) error {\n\treturn fmt.Errorf("bad %d", id)\n}\n`;
    fx = fixture(
      {
        "go.mod": `module example.com/app\n\ngo 1.24\n\nrequire github.com/EvanGribar/Callsign/runtimes/go/callsign v0.6.0\n`,
        "src/block.go": blockOrig,
        "src/single.go": singleOrig,
      },
      { namespace: "APP", include: ["src/**/*.go"] },
    );

    expect((await fx.cli("generate")).code).toBe(EXIT.ok);
    expect(fx.read("src/block.go")).toContain("callsign.Identify(");
    expect(fx.read("src/single.go")).toContain("callsign.Identify(");

    const ej = await fx.cli("eject", "--json");
    expect(ej.code).toBe(EXIT.ok);
    expect(ej.json.unwrapped).toBe(2);
    expect(ej.json.importsRemoved).toBe(2);
    expect(ej.json.uninstallCommands).toContain("go mod tidy");

    for (const [file, orig] of [
      ["src/block.go", blockOrig],
      ["src/single.go", singleOrig],
    ] as const) {
      const after = fx.read(file);
      expect(after).not.toContain("callsign");
      expect(after).toBe(orig);
      expect(scanSource(file, after).sites.filter((s) => s.code !== null)).toHaveLength(0);
    }
  });

  it("ejects Java, Kotlin, C#, PHP, and Ruby cleanly", async () => {
    const javaOrig = `package com.acme;\n\npublic class Pay {\n    public void run() {\n        throw new IllegalStateException("failed");\n    }\n}\n`;
    const kotlinOrig = `package com.acme\n\nfun run() {\n    throw IllegalArgumentException("bad")\n}\n`;
    const csharpOrig = `using System;\n\npublic class Pay {\n    public void Run() {\n        throw new InvalidOperationException("failed");\n    }\n}\n`;
    const phpOrig = `<?php\nfunction run() {\n    throw new \\RuntimeException("failed");\n}\n`;
    const rubyOrig = `def run\n  raise "boom"\nend\n`;

    fx = fixture(
      {
        "src/Pay.java": javaOrig,
        "src/Pay.kt": kotlinOrig,
        "src/Pay.cs": csharpOrig,
        "src/pay.php": phpOrig,
        "src/pay.rb": rubyOrig,
      },
      { namespace: "APP", include: ["src/**/*.{java,kt,cs,php,rb}"] },
    );

    expect((await fx.cli("generate")).code).toBe(EXIT.ok);
    expect(fx.read("src/Pay.java")).toContain("Callsign.identify(");
    expect(fx.read("src/Pay.kt")).toContain("Callsign.identify(");
    expect(fx.read("src/Pay.cs")).toContain("Callsign.Identify(");
    expect(fx.read("src/pay.php")).toContain("\\Callsign\\identify(");
    expect(fx.read("src/pay.rb")).toContain("Callsign.identify(");

    const ej = await fx.cli("eject", "--json");
    expect(ej.code).toBe(EXIT.ok);
    expect(ej.json.unwrapped).toBe(5);
    expect(ej.json.importsRemoved).toBe(4); // Java, Kotlin, C#, Ruby (PHP has no import)

    for (const file of ["src/Pay.java", "src/Pay.kt", "src/Pay.cs", "src/pay.php", "src/pay.rb"]) {
      const after = fx.read(file);
      expect(after).not.toMatch(/Callsign/i);
      expect(after).not.toContain("APP-");
      expect(scanSource(file, after).sites.filter((s) => s.code !== null)).toHaveLength(0);
    }

    // Ruby normalization keeps the semantically equivalent RuntimeError.new("boom")
    expect(fx.read("src/pay.rb")).toContain('raise RuntimeError.new("boom")');
  });
});

describe("callsign eject: mixed imports & runtime helper preservation", () => {
  it("prunes identify from mixed JS/TS ESM and CJS imports and reports remaining helpers", async () => {
    fx = fixture(
      {
        "src/mixed.ts":
          [
            `import { identify, getErrorCode } from "@callsign/runtime";`,
            `import { sentryIntegration } from "@callsign/runtime/observability";`,
            `export function init() { return sentryIntegration(); }`,
            `export function fail() { throw identify(new Error("oops"), "APP-12345678"); }`,
            `export function code(err: unknown) { return getErrorCode(err); }`,
          ].join("\n") + "\n",
        "src/mixed.cjs":
          [
            `const { identify, getErrorCode } = require("@callsign/runtime");`,
            `const { callsignErrorHandler } = require("@callsign/runtime/express");`,
            `function fail() { throw identify(new Error("oops"), "APP-87654321"); }`,
            `module.exports = { fail, getErrorCode, callsignErrorHandler };`,
          ].join("\n") + "\n",
      },
      { namespace: "APP", include: ["src/**/*.{ts,cjs}"] },
    );

    const ej = await fx.cli("eject", "--json");
    expect(ej.code).toBe(EXIT.ok);
    expect(ej.json.unwrapped).toBe(2);
    expect(ej.json.importsPruned).toBe(2);

    const tsAfter = fx.read("src/mixed.ts");
    expect(tsAfter).toContain('import { getErrorCode } from "@callsign/runtime";');
    expect(tsAfter).toContain('import { sentryIntegration } from "@callsign/runtime/observability";');
    expect(tsAfter).not.toContain("identify");

    const cjsAfter = fx.read("src/mixed.cjs");
    expect(cjsAfter).toContain('const { getErrorCode } = require("@callsign/runtime");');
    expect(cjsAfter).toContain('const { callsignErrorHandler } = require("@callsign/runtime/express");');
    expect(cjsAfter).not.toContain("identify");

    const followUps = ej.json.manualFollowUps as { kind: string; file: string | null; message: string }[];
    expect(
      followUps.some(
        (f) => f.kind === "runtime-helper" && f.file === "src/mixed.ts" && f.message.includes("getErrorCode"),
      ),
    ).toBe(true);
    expect(
      followUps.some(
        (f) => f.kind === "runtime-helper" && f.file === "src/mixed.ts" && f.message.includes("sentryIntegration"),
      ),
    ).toBe(true);
    expect(
      followUps.some(
        (f) => f.kind === "runtime-helper" && f.file === "src/mixed.cjs" && f.message.includes("getErrorCode"),
      ),
    ).toBe(true);
    expect(
      followUps.some(
        (f) => f.kind === "runtime-helper" && f.file === "src/mixed.cjs" && f.message.includes("callsignErrorHandler"),
      ),
    ).toBe(true);
  });

  it("prunes identify from mixed Python imports and keeps Go/Ruby/Java imports when other helpers remain", async () => {
    fx = fixture(
      {
        "src/mixed.py":
          [
            `from callsign import identify, get_error_code`,
            ``,
            `def f():`,
            `    raise identify(ValueError("bad"), "APP-11111111")`,
            ``,
            `def g(e):`,
            `    return get_error_code(e)`,
          ].join("\n") + "\n",
        "src/mixed.go":
          [
            `package main`,
            ``,
            `import (`,
            `\t"errors"`,
            ``,
            `\t"github.com/EvanGribar/Callsign/runtimes/go/callsign"`,
            `)`,
            ``,
            `func f() error { return callsign.Identify(errors.New("bad"), "APP-22222222") }`,
            `func g(err error) string { return callsign.GetErrorCode(err) }`,
          ].join("\n") + "\n",
      },
      { namespace: "APP", include: ["src/**/*.{py,go}"] },
    );

    const ej = await fx.cli("eject", "--json");
    expect(ej.code).toBe(EXIT.ok);
    expect(ej.json.unwrapped).toBe(2);

    const pyAfter = fx.read("src/mixed.py");
    expect(pyAfter).toContain("from callsign import get_error_code");
    expect(pyAfter).not.toContain("identify");

    const goAfter = fx.read("src/mixed.go");
    expect(goAfter).toContain('"github.com/EvanGribar/Callsign/runtimes/go/callsign"');
    expect(goAfter).toContain("callsign.GetErrorCode(err)");
    expect(goAfter).not.toContain("callsign.Identify");

    const followUps = ej.json.manualFollowUps as { kind: string; file: string | null }[];
    expect(followUps.some((f) => f.kind === "runtime-helper" && f.file === "src/mixed.py")).toBe(true);
    expect(followUps.some((f) => f.kind === "runtime-helper" && f.file === "src/mixed.go")).toBe(true);
  });
});

describe("callsign eject: dry-run, setup artifacts, workflows, AGENTS.md, and comments", () => {
  it("--dry-run --json modifies zero files on disk and reports edits, artifacts, and follow-ups", async () => {
    fx = fixture(
      {
        "package.json": JSON.stringify({ name: "dry-app", dependencies: { "@callsign/runtime": "0.6.0" } }),
        "src/app.ts":
          [
            `import { identify, getErrorCode } from "@callsign/runtime";`,
            `export function f() { throw identify(new Error("x"), "APP-12345678"); }`,
            `export const code = getErrorCode;`,
          ].join("\n") + "\n",
        ".callsign/errors.json": JSON.stringify({ version: 1, namespace: "APP", errors: {} }),
      },
      { namespace: "APP", include: ["src/**/*.ts"] },
    );

    const beforeSrc = fx.read("src/app.ts");
    const dry = await fx.cli("eject", "--dry-run", "--json");
    expect(dry.code).toBe(EXIT.ok);
    expect(dry.json.schemaVersion).toBe(1);
    expect(dry.json.command).toBe("eject");
    expect(dry.json.ok).toBe(true);
    expect(dry.json.dryRun).toBe(true);
    expect(dry.json.filesChanged).toEqual(["src/app.ts"]);
    expect(dry.json.artifacts.map((a: { path: string }) => a.path)).toContain("callsign.config.json");
    expect(dry.json.artifacts.map((a: { path: string }) => a.path)).toContain(".callsign");
    expect(dry.json.manualFollowUps.length).toBeGreaterThan(0);

    // Zero files modified on disk!
    expect(fx.read("src/app.ts")).toBe(beforeSrc);
    expect(existsSync(join(fx.root, "callsign.config.json"))).toBe(true);
    expect(existsSync(join(fx.root, ".callsign/errors.json"))).toBe(true);
  });

  it("reverses callsign setup: removes config, .callsign/, callsign.yml, and AGENTS.md Callsign section without deleting unrelated sections", async () => {
    fx = fixture(
      {
        "package.json": JSON.stringify({ name: "setup-app", type: "module" }),
        "src/index.ts": `export function run() {\n  throw new Error("boom");\n}\n`,
        ".git/config": `[remote "origin"]\n  url = https://github.com/acme/setup-app.git\n`,
        "AGENTS.md": `# My Project\n\nFollow these project rules.\n\n## Testing\n\nRun pnpm test.\n`,
      },
      null,
    );

    const setupRes = await fx.cli("setup", "--namespace", "APP", "--json");
    expect(setupRes.code).toBe(EXIT.ok);
    expect(existsSync(join(fx.root, "callsign.config.json"))).toBe(true);
    expect(existsSync(join(fx.root, ".callsign/errors.json"))).toBe(true);
    expect(existsSync(join(fx.root, ".github/workflows/callsign.yml"))).toBe(true);
    expect(fx.read("AGENTS.md")).toContain("## Error codes (Callsign)");

    const ej = await fx.cli("eject", "--json");
    expect(ej.code).toBe(EXIT.ok);
    expect(existsSync(join(fx.root, "callsign.config.json"))).toBe(false);
    expect(existsSync(join(fx.root, ".callsign"))).toBe(false);
    expect(existsSync(join(fx.root, ".github/workflows/callsign.yml"))).toBe(false);
    expect(existsSync(join(fx.root, "AGENTS.md"))).toBe(true);

    const agentsAfter = fx.read("AGENTS.md");
    expect(agentsAfter).not.toContain("## Error codes (Callsign)");
    expect(agentsAfter).toContain("# My Project");
    expect(agentsAfter).toContain("## Testing");
    expect(agentsAfter).toContain("Run pnpm test.");
  });

  it("deletes AGENTS.md or CLAUDE.md when removing the Callsign section leaves the file completely empty", async () => {
    fx = fixture(
      {
        "src/index.ts": `export function run() { throw new Error("boom"); }\n`,
        "AGENTS.md": `## Error codes (Callsign)\n\nUse callsign check.\n`,
        "CLAUDE.md": `## Error codes (Callsign)\n\nUse callsign check.\n`,
      },
      { namespace: "APP", include: ["src/**/*.ts"] },
    );

    const ej = await fx.cli("eject", "--json");
    expect(ej.code).toBe(EXIT.ok);
    expect(existsSync(join(fx.root, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(fx.root, "CLAUDE.md"))).toBe(false);
  });

  it("never deletes .github/workflows/callsign.yml if it contains custom non-Callsign jobs", async () => {
    const customWorkflow =
      [
        `name: CI`,
        `on: [pull_request]`,
        `jobs:`,
        `  callsign:`,
        `    runs-on: ubuntu-latest`,
        `    steps:`,
        `      - uses: actions/checkout@v4`,
        `      - uses: EvanGribar/Callsign@v0.6.0`,
        `  test:`,
        `    runs-on: ubuntu-latest`,
        `    steps:`,
        `      - uses: actions/checkout@v4`,
        `      - run: npm test`,
      ].join("\n") + "\n";

    fx = fixture(
      {
        "src/index.ts": `import { identify } from "@callsign/runtime";\nexport function f() { throw identify(new Error("x"), "APP-12345678"); }\n`,
        ".github/workflows/callsign.yml": customWorkflow,
      },
      { namespace: "APP", include: ["src/**/*.ts"] },
    );

    const ej = await fx.cli("eject", "--json");
    expect(ej.code).toBe(EXIT.ok);
    expect(existsSync(join(fx.root, ".github/workflows/callsign.yml"))).toBe(true);
    expect(fx.read(".github/workflows/callsign.yml")).toBe(customWorkflow);
    expect(
      ej.json.manualFollowUps.some(
        (f: { kind: string; file: string | null }) =>
          f.kind === "workflow" && f.file === ".github/workflows/callsign.yml",
      ),
    ).toBe(true);
  });

  it("--keep-artifacts preserves config, .callsign/, workflow, and AGENTS.md", async () => {
    fx = fixture(
      {
        "src/index.ts": `import { identify } from "@callsign/runtime";\nexport function f() { throw identify(new Error("x"), "APP-12345678"); }\n`,
        ".callsign/errors.json": JSON.stringify({ version: 1, namespace: "APP", errors: {} }),
        "AGENTS.md": `## Error codes (Callsign)\n\nUse callsign check.\n`,
      },
      { namespace: "APP", include: ["src/**/*.ts"] },
    );

    const ej = await fx.cli("eject", "--keep-artifacts", "--json");
    expect(ej.code).toBe(EXIT.ok);
    expect(ej.json.unwrapped).toBe(1);
    expect(ej.json.artifacts).toEqual([]);
    expect(existsSync(join(fx.root, "callsign.config.json"))).toBe(true);
    expect(existsSync(join(fx.root, ".callsign/errors.json"))).toBe(true);
    expect(existsSync(join(fx.root, "AGENTS.md"))).toBe(true);
  });

  it("strips assigned codes from callsign:failure comments by default and removes comments with --remove-comments", async () => {
    fx = fixture(
      {
        "src/ts.ts":
          [
            `export function f(err: unknown) {`,
            `  // callsign:failure[user-facing] APP-11111111 Stripe timeout`,
            `  // callsign-ignore expected`,
            `  throw err;`,
            `}`,
          ].join("\n") + "\n",
        "src/rust.rs":
          [
            `fn f() {`,
            `    // callsign:failure APP-22222222 Disk full`,
            `    // callsign-ignore`,
            `    panic!("oops");`,
            `}`,
          ].join("\n") + "\n",
      },
      { namespace: "APP", include: ["src/**/*.{ts,rs}"] },
    );

    // Default mode: strips codes, leaves comments, reports in manualFollowUps.
    const ejDefault = await fx.cli("eject", "--keep-artifacts", "--json");
    expect(ejDefault.code).toBe(EXIT.ok);
    expect(ejDefault.json.codesStripped).toBe(2);
    expect(ejDefault.json.commentsRemoved).toBe(0);
    expect(fx.read("src/ts.ts")).toContain("// callsign:failure[user-facing] Stripe timeout");
    expect(fx.read("src/ts.ts")).not.toContain("APP-11111111");
    expect(fx.read("src/ts.ts")).toContain("// callsign-ignore expected");
    expect(fx.read("src/rust.rs")).toContain("// callsign:failure Disk full");
    expect(fx.read("src/rust.rs")).not.toContain("APP-22222222");
    expect(ejDefault.json.manualFollowUps.filter((f: { kind: string }) => f.kind === "comments")).toHaveLength(2);

    // --remove-comments: deletes all callsign:failure and callsign-ignore comments.
    const ejRemove = await fx.cli("eject", "--remove-comments", "--json");
    expect(ejRemove.code).toBe(EXIT.ok);
    expect(ejRemove.json.commentsRemoved).toBe(4);
    expect(fx.read("src/ts.ts")).not.toContain("callsign:failure");
    expect(fx.read("src/ts.ts")).not.toContain("callsign-ignore");
    expect(fx.read("src/rust.rs")).not.toContain("callsign:failure");
    expect(fx.read("src/rust.rs")).not.toContain("callsign-ignore");
  });
});

describe("callsign eject: guardrails and monorepo workspaces", () => {
  it("refuses to modify any source file or delete artifacts when scan reports parse problems", async () => {
    const goodSrc = `import { identify } from "@callsign/runtime";\nexport function ok() { throw identify(new Error("ok"), "APP-12345678"); }\n`;
    fx = fixture(
      {
        "src/good.ts": goodSrc,
        "src/broken.ts": `export function bad( { throw new Error("syntax error");`,
      },
      { namespace: "APP", include: ["src/**/*.ts"] },
    );

    const ej = await fx.cli("eject", "--json");
    expect(ej.code).toBe(EXIT.failed);
    expect(ej.json.ok).toBe(false);
    expect(ej.json.problems.length).toBeGreaterThan(0);
    expect(fx.read("src/good.ts")).toBe(goodSrc);
    expect(existsSync(join(fx.root, "callsign.config.json"))).toBe(true);
  });

  it("never follows symlinks pointing outside the project root", async () => {
    const external = fixture(
      {
        "outside.ts": `import { identify } from "@callsign/runtime";\nthrow identify(new Error("ext"), "APP-12345678");\n`,
      },
      null,
    );
    try {
      fx = fixture(
        {
          "src/local.ts": `import { identify } from "@callsign/runtime";\nexport function f() { throw identify(new Error("local"), "APP-87654321"); }\n`,
        },
        { namespace: "APP", include: ["src/**/*.ts"] },
      );
      mkdirSync(join(fx.root, "src"), { recursive: true });
      symlinkSync(join(external.root, "outside.ts"), join(fx.root, "src/link.ts"));

      const ej = await fx.cli("eject", "--json");
      expect(ej.code).toBe(EXIT.ok);
      expect(fx.read("src/local.ts")).not.toContain("identify");
      // External file must remain completely untouched
      expect(external.read("outside.ts")).toContain("identify(");
    } finally {
      external.cleanup();
    }
  });

  it("ejects a monorepo workspace at the root via listProjects, including per-package configs and shared root CI/AGENTS.md", async () => {
    fx = fixture(
      {
        "package.json": JSON.stringify({
          name: "mono",
          private: true,
          workspaces: ["packages/*"],
          devDependencies: { "@callsign/cli": "0.6.0" },
        }),
        "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
        ".github/workflows/callsign.yml":
          [
            `name: Callsign`,
            `on: [pull_request]`,
            `jobs:`,
            `  callsign:`,
            `    runs-on: ubuntu-latest`,
            `    steps:`,
            `      - uses: actions/checkout@v4`,
            `      - uses: EvanGribar/Callsign@v0.6.0`,
          ].join("\n") + "\n",
        "AGENTS.md": `# Monorepo\n\n## Error codes (Callsign)\n\nRun callsign check.\n`,
        "packages/api/package.json": JSON.stringify({
          name: "@mono/api",
          type: "module",
          dependencies: { "@callsign/runtime": "0.6.0" },
        }),
        "packages/api/callsign.config.json": JSON.stringify({ namespace: "API", include: ["src/**/*.ts"] }),
        "packages/api/src/index.ts": `export function api() { throw new Error("api fail"); }\n`,
        "packages/web/package.json": JSON.stringify({
          name: "@mono/web",
          type: "module",
          dependencies: { "@callsign/runtime": "0.6.0" },
        }),
        "packages/web/callsign.config.json": JSON.stringify({ namespace: "WEB", include: ["src/**/*.ts"] }),
        "packages/web/src/index.ts": `export function web() { throw new Error("web fail"); }\n`,
      },
      null,
    );

    expect((await fx.cli("generate")).code).toBe(EXIT.ok);
    expect(fx.read("packages/api/src/index.ts")).toContain("identify(");
    expect(fx.read("packages/web/src/index.ts")).toContain("identify(");

    // Dry-run first
    const dry = await fx.cli("eject", "--dry-run", "--json");
    expect(dry.code).toBe(EXIT.ok);
    expect(dry.json.schemaVersion).toBe(1);
    expect(dry.json.command).toBe("eject");
    expect(dry.json.workspaces).toHaveLength(2);
    expect(dry.json.rootArtifacts.map((a: { path: string }) => a.path)).toContain(".github/workflows/callsign.yml");
    expect(existsSync(join(fx.root, "packages/api/callsign.config.json"))).toBe(true);

    // Real eject
    const ej = await fx.cli("eject", "--json");
    expect(ej.code).toBe(EXIT.ok);
    expect(ej.json.summary.projects).toBe(2);
    expect(ej.json.summary.unwrapped).toBe(2);
    expect(fx.read("packages/api/src/index.ts")).not.toContain("identify");
    expect(fx.read("packages/web/src/index.ts")).not.toContain("identify");
    expect(existsSync(join(fx.root, "packages/api/callsign.config.json"))).toBe(false);
    expect(existsSync(join(fx.root, "packages/api/.callsign"))).toBe(false);
    expect(existsSync(join(fx.root, "packages/web/callsign.config.json"))).toBe(false);
    expect(existsSync(join(fx.root, "packages/web/.callsign"))).toBe(false);
    expect(existsSync(join(fx.root, ".github/workflows/callsign.yml"))).toBe(false);
    expect(fx.read("AGENTS.md")).not.toContain("## Error codes (Callsign)");
    expect(fx.read("AGENTS.md")).toContain("# Monorepo");
    expect(ej.json.uninstallCommands.some((c: string) => c.includes("pnpm -w remove @callsign/cli"))).toBe(true);
  });
});
