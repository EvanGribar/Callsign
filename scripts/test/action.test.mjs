import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { runNode, createWorkDir, formatCodeBlock, hasRuntimeDependencies, isSupportedNodeVersion, resolveProjectDir } from "../../action/run.mjs";

const repo = resolve(import.meta.dirname, "../..");
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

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
    env: { ...process.env, GITHUB_WORKSPACE: join(root, "work"), RUNNER_TEMP: join(root, "tmp"), CALLSIGN_ACTION_TARBALL_DIR: join(root, "tarballs"), ...extra },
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
    const yml = readFileSync(join(repo, "action.yml"), "utf8");
    const script = readFileSync(join(repo, "action/run.mjs"), "utf8");
    for (const [, name] of script.matchAll(/INPUT_([A-Z_]+)/g)) {
      assert.ok(yml.includes(`INPUT_${name}:`), `action.yml does not pass INPUT_${name}`);
    }
  });

  it("enforces Node.js >=22.12 (#147)", () => {
    assert.equal(isSupportedNodeVersion("21.7.3"), false);
    assert.equal(isSupportedNodeVersion("22.11.0"), false);
    assert.equal(isSupportedNodeVersion("22.12.0"), true);
    assert.equal(isSupportedNodeVersion("23.0.0"), true);

    const preload = "Object.defineProperty(process.versions, 'node', { value: '22.11.0' });";
    const r = spawnSync(
      process.execPath,
      ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, join(sandbox(), "action/run.mjs")],
      { encoding: "utf8" },
    );
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Node\.js 22\.12 or newer.*22\.11\.0/);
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
    writeFileSync(join(stage, "package/package.json"), JSON.stringify({ name: "@callsign/cli", version: "1.0.0", type: "module" }));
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
});
