import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  createWorkDir,
  formatCodeBlock,
  getInput,
  hasRuntimeDependencies,
  isMainModule,
  isSupportedNodeVersion,
  resolveProjectDir,
  resolveSarifOutputPath,
  runNode,
} from "../../action/run.mjs";

const repo = resolve(import.meta.dirname, "../..");
const dirs = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A copy of the action with a chosen pin, a fake tarball folder and an empty workspace. */
function sandbox(pinLine) {
  const root = mkdtempSync(join(tmpdir(), "callsign-action-"));
  dirs.push(root);
  mkdirSync(join(root, "action"), { recursive: true });
  mkdirSync(join(root, "skills/callsign-setup"), { recursive: true });
  mkdirSync(join(root, "tarballs"));
  mkdirSync(join(root, "work"));
  cpSync(join(repo, "action/run.mjs"), join(root, "action/run.mjs"));
  cpSync(join(repo, "action/lib.mjs"), join(root, "action/lib.mjs"));
  writeFileSync(join(root, "skills/callsign-setup/SKILL.md"), pinLine ?? "no pin here\n");
  writeFileSync(join(root, "tarballs/callsign-cli-1.0.0.tgz"), "not really a tarball");
  return root;
}
const run = (root, extra = {}) =>
  spawnSync(process.execPath, [join(root, "action/run.mjs")], {
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_WORKSPACE: join(root, "work"),
      RUNNER_TEMP: join(root, "tmp"),
      CALLSIGN_ACTION_TARBALL_DIR: join(root, "tarballs"),
      ...extra,
    },
  });
const pin = (sha) => `| cli | https://example.com/v1.0.0/callsign-cli-1.0.0.tgz | \`${sha}\` |\n`;

describe("GitHub Action", () => {
  it("captures CLI output beyond the default one MiB limit", () => {
    const result = runNode(["-e", "process.stdout.write('x'.repeat(2 ** 21))"], process.env);
    assert.equal(result.status, 0);
    assert.equal(result.stdout.length, 2 ** 21);
  });

  it("refuses a tarball whose SHA-256 differs from the pin, before installing anything", () => {
    const r = run(sandbox(pin("0".repeat(64))));
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /expected 0{64}\. Not installing it/);
  });

  it("refuses a ref that has no pinned release", () => {
    const r = run(sandbox());
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /no pinned CLI release/);
  });

  it("declares every input the script reads", () => {
    const yml = readFileSync(join(repo, "action.yml"), "utf8").replace(/\r\n/g, "\n");
    const inputsBlock = /^inputs:\n((?: {2}.*\n?)*)/m.exec(yml)?.[1] ?? "";
    const declared = new Set([...inputsBlock.matchAll(/^ {2}([a-z0-9-]+):/gm)].map((m) => m[1]));
    const script = readFileSync(join(repo, "action/run.mjs"), "utf8");
    const readInputs = [...script.matchAll(/\b(?:getInput|flag)\("([a-z0-9-]+)"\)/g)].map((m) => m[1]);
    assert.ok(readInputs.length > 0, "expected to find getInput/flag calls in action/run.mjs");
    for (const name of readInputs) {
      assert.ok(declared.has(name), `action.yml does not declare input "${name}"`);
    }
  });

  it("documents every action.yml input in docs/github-action.md and skills/callsign-setup/references/manual-setup.md", () => {
    const yml = readFileSync(join(repo, "action.yml"), "utf8").replace(/\r\n/g, "\n");
    const inputsBlock = /^inputs:\n([\s\S]*?)(?=^\S|\s*$)/m.exec(yml)?.[1] ?? "";
    const inputs = [...inputsBlock.matchAll(/^ {2}([a-z0-9-]+):/gm)].map((m) => m[1]);
    assert.ok(inputs.length > 0, "expected to parse inputs from action.yml");

    const docs = readFileSync(join(repo, "docs/github-action.md"), "utf8");
    const skill = readFileSync(join(repo, "skills/callsign-setup/references/manual-setup.md"), "utf8");
    for (const name of inputs) {
      assert.ok(docs.includes(`| \`${name}\` |`), `docs/github-action.md Inputs table is missing \`${name}\``);
      assert.ok(
        skill.includes(`\`${name}\``),
        `skills/callsign-setup/references/manual-setup.md is missing \`${name}\``,
      );
    }
  });

  it("does not embed GitHub Actions expressions in action.yml description fields", () => {
    const lines = readFileSync(join(repo, "action.yml"), "utf8").replace(/\r\n/g, "\n").split("\n");
    for (const [index, line] of lines.entries()) {
      if (/^\s*description\s*:/.test(line)) {
        assert.doesNotMatch(
          line,
          /\$\{\{/,
          `action.yml:${index + 1} description must not contain GitHub Actions expressions (\${{ ... }})`,
        );
      }
    }
  });

  it("enforces Node.js ^22.18.0 || >=24.11.0 (#147)", () => {
    assert.equal(isSupportedNodeVersion("21.7.3"), false);
    assert.equal(isSupportedNodeVersion("22.11.0"), false);
    assert.equal(isSupportedNodeVersion("22.17.9"), false);
    assert.equal(isSupportedNodeVersion("23.0.0"), false);
    assert.equal(isSupportedNodeVersion("24.10.9"), false);
    assert.equal(isSupportedNodeVersion(""), false);
    assert.equal(isSupportedNodeVersion("not-a-version"), false);
    assert.equal(isSupportedNodeVersion("22.18.0"), true);
    assert.equal(isSupportedNodeVersion("24.11.0"), true);
    assert.equal(isSupportedNodeVersion("24.11.0-rc.1"), true);
    assert.equal(isSupportedNodeVersion("25.0.0"), true);

    const preload = "Object.defineProperty(process.versions, 'node', { value: '22.17.9' });";
    const r = spawnSync(
      process.execPath,
      ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, join(sandbox(), "action/run.mjs")],
      { encoding: "utf8" },
    );
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Node\.js \^22\.18\.0 or >=24\.11\.0.*22\.17\.9/);
  });

  it("allows ..foo directories, rejects escapes and symlinks, and uses unique temp dirs (#148)", () => {
    const root = sandbox();
    const ws = join(root, "work");
    const dotdotFoo = join(ws, "..foo");
    const outside = join(root, "outside");
    mkdirSync(dotdotFoo, { recursive: true });
    mkdirSync(outside, { recursive: true });

    const allowed = resolveProjectDir(ws, "..foo");
    assert.equal(allowed.project, realpathSync(dotdotFoo));
    assert.equal(allowed.rel, "..foo");

    assert.throws(() => resolveProjectDir(ws, ".."), /must stay inside the repository checkout/);
    assert.throws(() => resolveProjectDir(ws, "../outside"), /must stay inside the repository checkout/);

    const escapeLink = join(ws, "escape-link");
    symlinkSync(outside, escapeLink, process.platform === "win32" ? "junction" : "dir");
    assert.throws(() => resolveProjectDir(ws, "escape-link"), /must stay inside the repository checkout/);
    assert.throws(() => resolveProjectDir(ws, "escape-link/nested"), /must stay inside the repository checkout/);

    const tempBase = join(root, "runner-tmp");
    const d1 = createWorkDir({ RUNNER_TEMP: tempBase });
    const d2 = createWorkDir({ RUNNER_TEMP: tempBase });
    assert.notEqual(d1, d2);
    assert.notEqual(d1, join(tempBase, "callsign-action"));
    assert.match(d1, /callsign-action-/);
    assert.match(d2, /callsign-action-/);
  });

  it("uses a dynamic fence longer than any backtick run in summary output (#149)", () => {
    assert.equal(formatCodeBlock("hello", "text"), "```text\nhello\n```");

    const withTriple = "line1\n```\n### injected\n```";
    const blockTriple = formatCodeBlock(withTriple, "text");
    assert.ok(blockTriple.startsWith("````text\n"));
    assert.ok(blockTriple.endsWith("\n````"));

    const withQuad = "line1\n````\n### injected\n````";
    const blockQuad = formatCodeBlock(withQuad, "text");
    assert.ok(blockQuad.startsWith("`````text\n"));
    assert.ok(blockQuad.endsWith("\n`````"));
  });

  it("skips npm ci when the unpacked CLI tarball declares no runtime dependencies", () => {
    assert.equal(hasRuntimeDependencies({}), false);
    assert.equal(hasRuntimeDependencies({ dependencies: {} }), false);
    assert.equal(hasRuntimeDependencies({ dependencies: { commander: "^15.1.0" } }), true);

    // Build a minimal self-contained CLI tarball (no `dependencies` field).
    const stage = mkdtempSync(join(tmpdir(), "callsign-action-bundled-"));
    dirs.push(stage);
    mkdirSync(join(stage, "package/dist"), { recursive: true });
    writeFileSync(
      join(stage, "package/package.json"),
      JSON.stringify({ name: "@callsign/cli", version: "1.0.0", type: "module" }),
    );
    writeFileSync(join(stage, "package/dist/bin.js"), 'console.log("bundled cli check ok");\n');
    const tgzPath = join(stage, "callsign-cli-1.0.0.tgz");
    const pack = spawnSync("tar", ["-czf", tgzPath, "package"], { cwd: stage, encoding: "utf8" });
    assert.equal(pack.status, 0, pack.stderr);
    const sha = createHash("sha256").update(readFileSync(tgzPath)).digest("hex");

    const root = sandbox(pin(sha));
    cpSync(tgzPath, join(root, "tarballs/callsign-cli-1.0.0.tgz"));
    // Put a poison `npm` ahead of PATH so any accidental `npm ci` / `npm install` call fails immediately.
    const fakeBin = join(stage, "fake-bin");
    mkdirSync(fakeBin, { recursive: true });
    if (process.platform === "win32") {
      writeFileSync(join(fakeBin, "npm.cmd"), "@echo off\r\necho npm should not be invoked 1>&2\r\nexit /b 99\r\n");
    } else {
      writeFileSync(join(fakeBin, "npm"), "#!/bin/sh\necho npm should not be invoked >&2\nexit 99\n", { mode: 0o755 });
    }
    const pathSep = process.platform === "win32" ? ";" : ":";
    const r = run(root, { PATH: `${fakeBin}${pathSep}${process.env.PATH ?? ""}` });
    assert.equal(r.status, 0, `expected exit 0, got ${r.status}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
    assert.match(r.stdout, /bundled cli check ok/);
    assert.doesNotMatch(r.stdout + r.stderr, /npm should not be invoked|npm-shrinkwrap/);
  });

  it("declares native node24 runtime and sarif-file input/output without third-party upload steps", () => {
    const yml = readFileSync(join(repo, "action.yml"), "utf8").replace(/\r\n/g, "\n");
    assert.match(yml, /^runs:\n {2}using: node24\n {2}main: action\/run\.mjs$/m);
    const outputsBlock = /^outputs:\n((?: {2}.*\n?)*)/m.exec(yml)?.[1] ?? "";
    assert.match(outputsBlock, /^ {2}ok:/m);
    assert.match(outputsBlock, /^ {2}sarif-file:/m);
    assert.doesNotMatch(outputsBlock, /^\s+value:/m, "node24 action outputs must not declare composite value:");
    assert.ok(!yml.includes("upload-sarif"), "action.yml must not bundle upload-sarif");
    assert.ok(!yml.includes("security-events"), "action.yml must not request security-events permissions");
  });

  it("reads native hyphenated INPUT_* variables with underscore fallbacks", () => {
    assert.equal(getInput("working-directory", { "INPUT_WORKING-DIRECTORY": "apps/web" }), "apps/web");
    assert.equal(getInput("working-directory", { INPUT_WORKING_DIRECTORY: "apps/api" }), "apps/api");
    assert.equal(
      getInput("working-directory", { "INPUT_WORKING-DIRECTORY": "apps/web", INPUT_WORKING_DIRECTORY: "apps/api" }),
      "apps/web",
    );
    assert.equal(getInput("github-token", { "INPUT_GITHUB-TOKEN": "ghs_hyphen" }), "ghs_hyphen");
    assert.equal(getInput("github-token", { INPUT_GITHUB_TOKEN: "ghs_under" }), "ghs_under");
    assert.equal(getInput("sarif-file", {}), "");
  });

  it("resolves sarif-file inside working-directory and rejects escapes", () => {
    const root = sandbox();
    const ws = join(root, "work");
    const pkg = join(ws, "packages/app");
    const outside = join(root, "outside");
    mkdirSync(pkg, { recursive: true });
    mkdirSync(outside, { recursive: true });

    assert.equal(resolveSarifOutputPath(ws, ws, ""), null);
    assert.equal(resolveSarifOutputPath(ws, ws, "   "), null);

    const atRoot = resolveSarifOutputPath(ws, ws, "callsign.sarif");
    assert.equal(atRoot.relWorkspace, "callsign.sarif");

    const nested = resolveSarifOutputPath(ws, pkg, "reports/callsign.sarif");
    assert.equal(nested.relWorkspace, "packages/app/reports/callsign.sarif");

    assert.throws(() => resolveSarifOutputPath(ws, pkg, "../escape.sarif"), /must stay inside working-directory/);
    assert.throws(() => resolveSarifOutputPath(ws, pkg, "."), /must stay inside working-directory/);
    assert.throws(
      () => resolveSarifOutputPath(ws, pkg, join(root, "abs.sarif")),
      /must be a path relative to working-directory/,
    );

    const escapeLink = join(pkg, "out-link");
    symlinkSync(outside, escapeLink, process.platform === "win32" ? "junction" : "dir");
    assert.throws(() => resolveSarifOutputPath(ws, pkg, "out-link/report.sarif"), /must stay inside working-directory/);
  });

  it("writes sarif-file and GITHUB_OUTPUT even when callsign check exits 1", () => {
    const root = sandbox();
    const pkgSrc = join(root, "stub-pkg");
    mkdirSync(join(pkgSrc, "dist"), { recursive: true });
    writeFileSync(
      join(pkgSrc, "package.json"),
      JSON.stringify({ name: "@callsign/cli", version: "1.0.0", type: "module" }),
    );
    writeFileSync(
      join(pkgSrc, "npm-shrinkwrap.json"),
      JSON.stringify({
        name: "@callsign/cli",
        version: "1.0.0",
        lockfileVersion: 3,
        requires: true,
        packages: { "": { name: "@callsign/cli", version: "1.0.0" } },
      }),
    );
    writeFileSync(
      join(pkgSrc, "dist/bin.js"),
      [
        'import { mkdirSync, writeFileSync } from "node:fs";',
        'import { dirname, resolve } from "node:path";',
        "const args = process.argv.slice(2);",
        'const cwdIdx = args.indexOf("--cwd");',
        "const cwd = cwdIdx >= 0 ? args[cwdIdx + 1] : process.cwd();",
        'const sarifIdx = args.indexOf("--sarif-file");',
        "if (sarifIdx >= 0) {",
        "  const outPath = resolve(cwd, args[sarifIdx + 1]);",
        "  mkdirSync(dirname(outPath), { recursive: true });",
        '  writeFileSync(outPath, JSON.stringify({ version: "2.1.0", runs: [] }) + "\\n");',
        "}",
        'process.stdout.write("Callsign check failed.\\n");',
        "process.exit(1);",
      ].join("\n"),
    );

    const tarballPath = join(root, "tarballs/callsign-cli-1.0.0.tgz");
    const pack = spawnSync("tar", ["-czf", tarballPath, "-C", root, "stub-pkg"], { encoding: "utf8" });
    assert.equal(pack.status, 0, pack.stderr);
    const sha = createHash("sha256").update(readFileSync(tarballPath)).digest("hex");
    writeFileSync(join(root, "skills/callsign-setup/SKILL.md"), pin(sha));

    const pkgDir = join(root, "work/packages/app");
    mkdirSync(pkgDir, { recursive: true });
    const outputFile = join(root, "github-output.txt");
    const summaryFile = join(root, "github-summary.md");
    writeFileSync(outputFile, "");
    writeFileSync(summaryFile, "");

    const r = run(root, {
      INPUT_WORKING_DIRECTORY: "packages/app",
      INPUT_SARIF_FILE: "reports/callsign.sarif",
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
    });

    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(existsSync(join(pkgDir, "reports/callsign.sarif")), true);
    const ghOut = readFileSync(outputFile, "utf8");
    assert.match(ghOut, /^ok=false$/m);
    assert.match(ghOut, /^sarif-file=packages\/app\/reports\/callsign\.sarif$/m);
    const ghSummary = readFileSync(summaryFile, "utf8");
    assert.match(ghSummary, /Callsign check: failed/);
  });

  /** Builds a sandboxed action tarball whose stub CLI runs `binSource`. */
  function sandboxWithStubCli(binSource) {
    const root = sandbox();
    const pkgSrc = join(root, "stub-pkg");
    mkdirSync(join(pkgSrc, "dist"), { recursive: true });
    writeFileSync(
      join(pkgSrc, "package.json"),
      JSON.stringify({ name: "@callsign/cli", version: "1.0.0", type: "module" }),
    );
    writeFileSync(
      join(pkgSrc, "npm-shrinkwrap.json"),
      JSON.stringify({
        name: "@callsign/cli",
        version: "1.0.0",
        lockfileVersion: 3,
        requires: true,
        packages: { "": { name: "@callsign/cli", version: "1.0.0" } },
      }),
    );
    writeFileSync(join(pkgSrc, "dist/bin.js"), binSource);

    const tarballPath = join(root, "tarballs/callsign-cli-1.0.0.tgz");
    const pack = spawnSync("tar", ["-czf", tarballPath, "-C", root, "stub-pkg"], { encoding: "utf8" });
    assert.equal(pack.status, 0, pack.stderr);
    const sha = createHash("sha256").update(readFileSync(tarballPath)).digest("hex");
    writeFileSync(join(root, "skills/callsign-setup/SKILL.md"), pin(sha));

    const outputFile = join(root, "github-output.txt");
    const summaryFile = join(root, "github-summary.md");
    writeFileSync(outputFile, "");
    writeFileSync(summaryFile, "");
    return { root, outputFile, summaryFile };
  }

  it("populates Job Summary with structured exit-code-2 error details and emits a config error annotation", () => {
    const { root, outputFile, summaryFile } = sandboxWithStubCli(
      [
        "const args = process.argv.slice(2);",
        'if (!args.includes("--json")) {',
        '  process.stderr.write("expected --json flag\\n");',
        "  process.exit(2);",
        "}",
        "process.stdout.write(JSON.stringify({",
        "  schemaVersion: 1,",
        '  command: "check",',
        "  ok: false,",
        "  error: {",
        '    type: "config-invalid",',
        '    message: "Invalid callsign.config.json",',
        '    details: ["namespace must be uppercase", "registry path is empty"],',
        '    hint: "Fix callsign.config.json and run callsign doctor.",',
        "  },",
        '}) + "\\n");',
        "process.exit(2);",
      ].join("\n"),
    );

    const r = run(root, {
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
    });

    assert.equal(r.status, 1, r.stdout + r.stderr);
    const ghSummary = readFileSync(summaryFile, "utf8");
    assert.match(ghSummary, /Callsign check: failed/);
    assert.match(ghSummary, /Invalid callsign\.config\.json/);
    assert.match(ghSummary, /namespace must be uppercase/);
    assert.match(ghSummary, /registry path is empty/);
    assert.doesNotMatch(ghSummary, /```text\n\s*\n```/);
    assert.match(
      r.stdout,
      /::error::callsign check failed with an error \(config-invalid\): Invalid callsign\.config\.json/,
    );
    assert.doesNotMatch(r.stdout, /by hand/);
  });

  it("emits capped inline annotations prefixed with working-directory and notes omitted issues in Job Summary", () => {
    const { root, outputFile, summaryFile } = sandboxWithStubCli(
      [
        "const issues = Array.from({ length: 24 }, (_, i) => ({",
        '  type: "missing-identifier",',
        "  file: `src/file-${i + 1}.ts`,",
        "  line: i + 10,",
        "  message: `Error at line ${i + 10} has no Callsign code`,",
        '  fix: { action: "generate", command: "callsign generate --json", autoFixable: true, instructions: "Run generate." },',
        "}));",
        "process.stdout.write(JSON.stringify({",
        "  schemaVersion: 1,",
        '  command: "check",',
        "  ok: false,",
        "  autoFixable: true,",
        "  issues,",
        '}) + "\\n");',
        "process.exit(1);",
      ].join("\n"),
    );

    mkdirSync(join(root, "work/packages/web"), { recursive: true });
    const r = run(root, {
      INPUT_WORKING_DIRECTORY: "packages/web",
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
    });

    assert.equal(r.status, 1, r.stdout + r.stderr);
    const inlineErrors = r.stdout.split("\n").filter((line) => line.startsWith("::error file="));
    assert.equal(inlineErrors.length, 10, `expected 10 inline annotations, got ${inlineErrors.length}`);
    assert.match(
      inlineErrors[0],
      /^::error file=packages\/web\/src\/file-1\.ts,line=10,title=Callsign \(missing-identifier\)::/,
    );
    assert.match(r.stdout, /::error::callsign check failed .*Run `callsign generate`/);

    const ghSummary = readFileSync(summaryFile, "utf8");
    assert.match(ghSummary, /4 more issues omitted \(showing first 20 of 24\)/);
    assert.match(ghSummary, /Inline annotations are capped at 10 per step; 14 additional located issues/);
  });

  it("suppresses inline annotations and cap notice when annotations input is false", () => {
    const { root, outputFile, summaryFile } = sandboxWithStubCli(
      [
        "const issues = Array.from({ length: 12 }, (_, i) => ({",
        '  type: "missing-identifier",',
        "  file: `src/file-${i + 1}.ts`,",
        "  line: i + 1,",
        "  message: `Missing code #${i + 1}`,",
        '  fix: { action: "generate", command: "callsign generate --json", autoFixable: true, instructions: "Run generate." },',
        "}));",
        "process.stdout.write(JSON.stringify({",
        "  schemaVersion: 1,",
        '  command: "check",',
        "  ok: false,",
        "  autoFixable: true,",
        "  issues,",
        '}) + "\\n");',
        "process.exit(1);",
      ].join("\n"),
    );

    const r = run(root, {
      INPUT_ANNOTATIONS: "false",
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
    });

    assert.equal(r.status, 1, r.stdout + r.stderr);
    const inlineErrors = r.stdout.split("\n").filter((line) => line.startsWith("::error file="));
    assert.equal(
      inlineErrors.length,
      0,
      `expected 0 inline annotations when annotations=false, got ${inlineErrors.length}`,
    );
    assert.match(r.stdout, /::error::callsign check failed .*Run `callsign generate`/);

    const ghOut = readFileSync(outputFile, "utf8");
    assert.match(ghOut, /^ok=false$/m);
    const ghSummary = readFileSync(summaryFile, "utf8");
    assert.match(ghSummary, /Callsign check: failed/);
    assert.doesNotMatch(ghSummary, /Inline annotations are capped/);
  });

  it("falls back safely on non-JSON output and reports omitted line counts in Job Summary", () => {
    const { root, outputFile, summaryFile } = sandboxWithStubCli(
      [
        "const lines = Array.from({ length: 70 }, (_, i) => `legacy line ${i + 1}`);",
        'process.stdout.write(lines.slice(0, 65).join("\\n") + "\\n");',
        'process.stderr.write(lines.slice(65).join("\\n") + "\\n");',
        "process.exit(1);",
      ].join("\n"),
    );

    const r = run(root, {
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
    });

    assert.equal(r.status, 1, r.stdout + r.stderr);
    const ghSummary = readFileSync(summaryFile, "utf8");
    assert.match(ghSummary, /legacy line 1/);
    assert.match(ghSummary, /10 more lines omitted \(showing first 60 of 70\)/);
  });

  it("emits a warning when comment: true is set with diff: false on a pull request", () => {
    const { root, outputFile, summaryFile } = sandboxWithStubCli(
      [
        "process.stdout.write(JSON.stringify({",
        "  schemaVersion: 1,",
        '  command: "check",',
        "  ok: true,",
        "  autoFixable: false,",
        "  issues: [],",
        "  summary: { filesAnalyzed: 2, errorLocations: 3, identified: 3, ambiguous: 0 },",
        '}) + "\\n");',
        "process.exit(0);",
      ].join("\n"),
    );

    const r = run(root, {
      GITHUB_BASE_REF: "main",
      INPUT_DIFF: "false",
      INPUT_COMMENT: "true",
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
    });

    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /::warning::comment: true requires diff: true on pull requests/);
  });

  it("verifies and executes a pinned cli-bundle directly without tar or npm, and strips both token keys from childEnv", () => {
    const root = sandbox();
    const bundlePath = join(root, "tarballs/callsign-cli-bundle-1.0.0.mjs");
    writeFileSync(
      bundlePath,
      [
        'const hasHyphenToken = "INPUT_GITHUB-TOKEN" in process.env;',
        'const hasUnderToken = "INPUT_GITHUB_TOKEN" in process.env;',
        "if (hasHyphenToken || hasUnderToken) {",
        "  process.stderr.write(`token leaked: hyphen=${hasHyphenToken} under=${hasUnderToken}\\n`);",
        "  process.exit(2);",
        "}",
        "const args = process.argv.slice(2);",
        'const cwdIdx = args.indexOf("--cwd");',
        'const cwd = cwdIdx >= 0 ? args[cwdIdx + 1] : "";',
        "process.stdout.write(JSON.stringify({",
        "  schemaVersion: 1,",
        '  command: "check",',
        "  ok: true,",
        "  autoFixable: false,",
        "  issues: [],",
        "  summary: { filesAnalyzed: 1, errorLocations: 1, identified: 1, ambiguous: 0 },",
        "  cwd,",
        '}) + "\\n");',
        "process.exit(0);",
      ].join("\n"),
    );
    const sha = createHash("sha256").update(readFileSync(bundlePath)).digest("hex");
    // Pin both cli (invalid tarball content) and cli-bundle: the action must prefer cli-bundle
    // and never touch tar or npm.
    writeFileSync(
      join(root, "skills/callsign-setup/SKILL.md"),
      [
        `| cli | https://example.com/v1.0.0/callsign-cli-1.0.0.tgz | \`${"0".repeat(64)}\` |`,
        `| cli-bundle | https://example.com/v1.0.0/callsign-cli-bundle-1.0.0.mjs | \`${sha}\` |`,
      ].join("\n") + "\n",
    );

    const pkgDir = join(root, "work/apps/web");
    mkdirSync(pkgDir, { recursive: true });
    const outputFile = join(root, "github-output.txt");
    const summaryFile = join(root, "github-summary.md");
    writeFileSync(outputFile, "");
    writeFileSync(summaryFile, "");

    const r = run(root, {
      "INPUT_WORKING-DIRECTORY": "apps/web",
      "INPUT_GITHUB-TOKEN": "ghs_secret_hyphen",
      INPUT_GITHUB_TOKEN: "ghs_secret_under",
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
    });

    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(readFileSync(outputFile, "utf8"), /^ok=true$/m);
    assert.match(readFileSync(summaryFile, "utf8"), /Callsign check: passed/);

    // Tampered bundle must be rejected before executing anything.
    writeFileSync(bundlePath, 'throw new Error("tampered bundle must never run");\n');
    const bad = run(root, {
      "INPUT_WORKING-DIRECTORY": "apps/web",
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
    });
    assert.equal(bad.status, 1);
    assert.match(bad.stdout + bad.stderr, new RegExp(`expected ${sha}\\. Not installing it`));
    assert.doesNotMatch(bad.stdout + bad.stderr, /tampered bundle must never run/);
  });

  it("canonicalizes entry paths for symlinks and Windows drive-letter casing", () => {
    const root = sandbox();
    const scriptPath = join(root, "action/run.mjs");
    const moduleUrl = pathToFileURL(scriptPath).href;

    assert.equal(isMainModule(undefined, moduleUrl), false);
    assert.equal(isMainModule("", moduleUrl), false);
    assert.equal(isMainModule(join(root, "action/other.mjs"), moduleUrl), false);
    assert.equal(isMainModule(scriptPath, moduleUrl), true);

    const linkedActionDir = join(root, "linked-action");
    symlinkSync(join(root, "action"), linkedActionDir, process.platform === "win32" ? "junction" : "dir");
    assert.equal(isMainModule(join(linkedActionDir, "run.mjs"), moduleUrl), true);

    const winModuleUrl = "file:///C:/actions/Callsign/action/run.mjs";
    const winLowerEntry =
      process.platform === "win32" ? "c:\\actions\\callsign\\action\\run.mjs" : "/c:/actions/callsign/action/run.mjs";
    const winExactEntry =
      process.platform === "win32" ? "C:\\actions\\Callsign\\action\\run.mjs" : "/C:/actions/Callsign/action/run.mjs";
    assert.equal(isMainModule(winLowerEntry, winModuleUrl, "win32"), true);
    assert.equal(isMainModule(winLowerEntry, winModuleUrl, "linux"), false);
    assert.equal(isMainModule(winExactEntry, winModuleUrl, "linux"), true);
  });

  it("executes main() when action/run.mjs is invoked through a symlink", () => {
    const root = sandbox();
    const linkedActionDir = join(root, "linked-action");
    symlinkSync(join(root, "action"), linkedActionDir, process.platform === "win32" ? "junction" : "dir");

    const dirLinkRun = spawnSync(process.execPath, [join(linkedActionDir, "run.mjs")], {
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_WORKSPACE: join(root, "work"),
        RUNNER_TEMP: join(root, "tmp"),
        CALLSIGN_ACTION_TARBALL_DIR: join(root, "tarballs"),
      },
    });
    assert.equal(dirLinkRun.status, 1, dirLinkRun.stdout + dirLinkRun.stderr);
    assert.match(dirLinkRun.stdout + dirLinkRun.stderr, /no pinned CLI release/);

    if (process.platform !== "win32") {
      const fileLink = join(root, "run-link.mjs");
      symlinkSync(join(root, "action/run.mjs"), fileLink);
      const fileLinkRun = spawnSync(process.execPath, [fileLink], {
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_WORKSPACE: join(root, "work"),
          RUNNER_TEMP: join(root, "tmp"),
          CALLSIGN_ACTION_TARBALL_DIR: join(root, "tarballs"),
        },
      });
      assert.equal(fileLinkRun.status, 1, fileLinkRun.stdout + fileLinkRun.stderr);
      assert.match(fileLinkRun.stdout + fileLinkRun.stderr, /no pinned CLI release/);
    }
  });
});
